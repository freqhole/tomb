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
    peer::{Clock, GroupCreateOptions, PeerOptions, PEER_CORE_APP},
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
async fn outbox_retries_unreachable_custom_items_when_targeted_or_due() {
    struct Unreachable;

    #[async_trait]
    impl OutboxKind for Unreachable {
        async fn send(&self, _: &OutboxItem) -> OutboxDelivery {
            OutboxDelivery::Retry("unreachable".into())
        }
    }

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let target = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(crate::social::MemorySocialStore::new(signer.key().clone()).unwrap());
    let core = open(store, &network, signer, &clock, None);
    core.idle().await.unwrap();
    core.register_outbox_kind("custom", Arc::new(Unreachable))
        .unwrap();
    core.idle().await.unwrap();
    let item = core
        .outbox()
        .enqueue(OutboxDraft {
            id: "custom".into(),
            kind: "custom".into(),
            target: target.clone(),
            payload_ref: "payload".into(),
            expires_at: None,
        })
        .await
        .unwrap();
    let due = item.next_attempt_at.unwrap();
    assert_eq!(item.attempts, 1);

    core.outbox_reachable(None);
    core.idle().await.unwrap();
    let item = &core.outbox().list(Default::default()).await.unwrap().items[0];
    assert_eq!(item.attempts, 1);

    core.outbox_reachable(Some(target));
    core.idle().await.unwrap();
    let item = &core.outbox().list(Default::default()).await.unwrap().items[0];
    assert_eq!(item.attempts, 2);
    assert_eq!(item.next_attempt_at, Some(due));

    clock.advance_to(due);
    core.idle().await.unwrap();
    let item = &core.outbox().list(Default::default()).await.unwrap().items[0];
    assert_eq!(item.attempts, 3);
    core.shutdown().await.unwrap();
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

struct ReceivingSeal(std::sync::Mutex<PeerKey>, PeerKey);

#[async_trait]
impl super::super::chat::SealPort for ReceivingSeal {
    async fn seal(
        &self,
        _: &PeerKey,
        _: &str,
        _: &[u8],
        _: UnixMillis,
    ) -> Result<Vec<super::super::chat::ChatCarrierEnvelope>, String> {
        Ok(Vec::new())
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
        sealed: &super::super::chat::Ciphertext,
        _: UnixMillis,
    ) -> super::super::chat::OpenedItem {
        use super::super::chat::{OpenedChat, OpenedItem, CHAT_CONTENT_TYPE};
        OpenedItem {
            chats: vec![OpenedChat {
                sender: self.0.lock().unwrap().clone(),
                peer: self.1.clone(),
                content_type: CHAT_CONTENT_TYPE.into(),
                body: sealed.as_bytes().to_vec(),
            }],
            carry: Vec::new(),
            taken: true,
        }
    }
}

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

struct OfflineSeal;

#[tokio::test]
async fn profile_save_does_not_wait_for_a_presence_dial() {
    use crate::{
        peer::{Cancel, DialError, ProfilePatch, Stream, StreamHandler, Transport},
        social::MemorySocialStore,
    };

    struct StalledTransport {
        key: PeerKey,
        started: Arc<Notify>,
    }

    #[async_trait]
    impl Transport for StalledTransport {
        fn self_key(&self) -> &PeerKey {
            &self.key
        }

        async fn dial(&self, _: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
            self.started.notify_one();
            pending().await
        }

        fn on_stream(&self, _: StreamHandler) -> Cancel {
            Cancel::new(|| {})
        }
    }

    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    super::super::settings::save_peer(store.as_ref(), &Default::default(), &friend, clock.now())
        .await
        .unwrap();
    let started = Arc::new(Notify::new());
    let options = PeerOptions::new(
        SenderProfile {
            name: "peer".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(StalledTransport {
            key: signer.key().clone(),
            started: started.clone(),
        }),
        signer,
        Arc::new(clock),
        Arc::new(SeqIds::new("presence")),
    );
    let core = PeerCore::open(options).unwrap();
    timeout(Duration::from_secs(2), started.notified())
        .await
        .unwrap();
    timeout(
        Duration::from_millis(250),
        core.profile_update(ProfilePatch {
            name: Some("updated".into()),
            ..ProfilePatch::default()
        }),
    )
    .await
    .expect("profile update waited for a stalled dial")
    .unwrap();
    core.shutdown().await.unwrap();
}

#[tokio::test]
async fn chat_hides_a_legacy_thread_and_receives_in_the_derived_thread() {
    use super::super::chat::{
        pair_thread, write_chat_history, Ciphertext, PeerChatOptions, StoredChatMessage,
        ThreadRecord,
    };
    use crate::social::MemorySocialStore;
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let legacy = "chat-thread:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    write_chat_history(
        store.as_ref(),
        &ThreadRecord {
            thread_id: legacy.into(),
            members: vec![signer.key().clone(), friend.clone()],
            created_at: 1,
        },
        &[StoredChatMessage::new(
            "old",
            legacy,
            friend.clone(),
            2,
            "old preview",
        )],
    )
    .await
    .unwrap();
    let thread = pair_thread(signer.key(), &friend).unwrap();
    let seal = Arc::new(ReceivingSeal(std::sync::Mutex::new(friend.clone()), friend));
    let core = open(
        store,
        &network,
        signer,
        &clock,
        Some(PeerChatOptions::new(seal, None)),
    );
    let error = core.chat().send(legacy, "hello").await.unwrap_err();
    assert_eq!(error.code.as_str(), "stale_thread");
    assert!(core
        .inner
        .outbox_active("chat-message")
        .await
        .unwrap()
        .is_empty());
    assert!(core.chat().threads().await.unwrap().is_empty());
    let snapshot = core.snapshot().await.unwrap().chat;
    assert!(snapshot.threads.is_empty());
    assert_eq!(snapshot.unread_total, 0);
    assert!(!core
        .inbox()
        .list(InboxListOptions::default())
        .await
        .unwrap()
        .items
        .iter()
        .any(|entry| entry.kind == "chat-message"));

    core.chat()
        .receive(&Ciphertext::from_sealed(
            serde_json::to_vec(&serde_json::json!({
                "v": 2, "kind": "text", "nonce": "00000000000000000000000000000001",
                "at": 3, "text": "new preview",
            }))
            .unwrap(),
        ))
        .await
        .unwrap();
    let snapshot = core.snapshot().await.unwrap().chat;
    assert_eq!(snapshot.unread_total, 1);
    assert_eq!(snapshot.threads.len(), 1);
    let summary = &snapshot.threads[0];
    assert_eq!(summary.id, thread);
    assert_eq!(summary.unread, 1);
    assert_eq!(summary.last_message.as_ref().unwrap().text, "new preview");
    let inbox = core
        .inbox()
        .list(InboxListOptions::default())
        .await
        .unwrap();
    let chat_targets: Vec<_> = inbox
        .items
        .iter()
        .filter(|entry| entry.kind == "chat-message")
        .map(|entry| &entry.target.id)
        .collect();
    assert_eq!(chat_targets, [&thread]);
}

#[async_trait]
impl super::super::chat::SealPort for OfflineSeal {
    async fn seal(
        &self,
        _: &PeerKey,
        _: &str,
        _: &[u8],
        _: UnixMillis,
    ) -> Result<Vec<super::super::chat::ChatCarrierEnvelope>, String> {
        Err("offline".into())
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

#[tokio::test]
async fn chat_edits_coalesce_while_unsealed_without_spending_revisions() {
    use super::super::chat::PeerChatOptions;
    use crate::{
        record::RecordLimits,
        social::{MemorySocialStore, OrderedPage, RecordId},
    };

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let core = open(
        store.clone(),
        &network,
        signer,
        &clock,
        Some(PeerChatOptions::new(Arc::new(OfflineSeal), None)),
    );
    core.idle().await.unwrap();
    let thread = core.chat().open(&friend).await.unwrap();
    let message = core.chat().send(&thread, "original").await.unwrap();
    core.idle().await.unwrap();
    let initial = core.inner.outbox_active("chat-message").await.unwrap();
    assert_eq!(initial.len(), 1);

    core.chat()
        .edit(&thread, &message, "revision one")
        .await
        .unwrap();
    core.idle().await.unwrap();
    let first = core.inner.outbox_active("chat-message").await.unwrap();
    assert_eq!(first.len(), 2);
    let edit_item = first
        .iter()
        .find(|item| item.id != initial[0].id)
        .unwrap()
        .clone();

    for text in ["revision two", "revision three"] {
        core.chat().edit(&thread, &message, text).await.unwrap();
        core.idle().await.unwrap();
    }

    let active = core.inner.outbox_active("chat-message").await.unwrap();
    assert_eq!(active.len(), 2);
    assert!(active.iter().any(|item| item.id == edit_item.id));
    let mut tx = store.begin().await.unwrap();
    let row = tx
        .load_opaque(
            "chat_out",
            &RecordId::new(&edit_item.id).unwrap(),
            RecordLimits::DEFAULT,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.value["content"]["rev"], 1);
    assert_eq!(row.value["content"]["text"], "revision three");
    tx.rollback().await;
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 1,
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items[0].text, "revision three");
    assert_eq!(page.items[0].edited.as_ref().unwrap().count, 1);

    core.chat().remove(&thread, &message).await.unwrap();
    core.idle().await.unwrap();
    let active = core.inner.outbox_active("chat-message").await.unwrap();
    assert_eq!(active.len(), 2);
    assert!(active.iter().any(|item| item.id == edit_item.id));
    let mut tx = store.begin().await.unwrap();
    let row = tx
        .load_opaque(
            "chat_out",
            &RecordId::new(&edit_item.id).unwrap(),
            RecordLimits::DEFAULT,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.value["content"]["kind"], "delete");
    assert!(row.value["content"].get("text").is_none());
    assert!(!row.value.to_string().contains("revision three"));
    tx.rollback().await;
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 1,
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items[0].text, "");
    assert_eq!(
        page.items[0].deleted.as_ref().unwrap().scope,
        crate::peer::ChatDeleteScope::Everyone
    );
    core.shutdown().await.unwrap();
}

#[tokio::test]
async fn chat_reaction_coalesces_unsealed_and_enforces_sender_cap() {
    use super::super::chat::{
        pair_thread, write_chat_history, ChatErrorCode, PeerChatOptions, StoredChatMessage,
        ThreadRecord,
    };
    use crate::{
        record::RecordLimits,
        social::{MemorySocialStore, OrderedPage, RecordId},
    };

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let thread = pair_thread(signer.key(), &friend).unwrap();
    let target = "00000000000000000000000000000001";
    write_chat_history(
        store.as_ref(),
        &ThreadRecord {
            thread_id: thread.clone(),
            members: vec![signer.key().clone(), friend.clone()],
            created_at: 1,
        },
        &[StoredChatMessage::new(target, &thread, friend, 1, "parent")],
    )
    .await
    .unwrap();
    let core = open(
        store.clone(),
        &network,
        signer,
        &clock,
        Some(PeerChatOptions::new(Arc::new(OfflineSeal), None)),
    );
    core.chat()
        .react(&thread, target, "like", true)
        .await
        .unwrap();
    core.idle().await.unwrap();
    let active = core.inner.outbox_active("chat-message").await.unwrap();
    assert_eq!(active.len(), 1);
    core.chat()
        .react(&thread, target, "like", false)
        .await
        .unwrap();
    core.idle().await.unwrap();
    let replaced = core.inner.outbox_active("chat-message").await.unwrap();
    assert_eq!(replaced.len(), 1);
    assert_eq!(replaced[0].id, active[0].id);
    let mut tx = store.begin().await.unwrap();
    let row = tx
        .load_opaque(
            "chat_out",
            &RecordId::new(&active[0].id).unwrap(),
            RecordLimits::DEFAULT,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.value["content"]["on"], false);
    assert_eq!(row.value["content"]["at"], clock.now().get() + 1);
    tx.rollback().await;
    for index in 0..16 {
        core.chat()
            .react(&thread, target, &format!("key-{index}"), true)
            .await
            .unwrap();
        core.idle().await.unwrap();
    }
    let error = core
        .chat()
        .react(&thread, target, "extra", true)
        .await
        .unwrap_err();
    assert_eq!(error.code, ChatErrorCode::LimitReached);
    for key in ["", " ", "line\nbreak", &"x".repeat(65)] {
        assert_eq!(
            core.chat()
                .react(&thread, target, key, true)
                .await
                .unwrap_err()
                .code,
            ChatErrorCode::InvalidReaction
        );
    }
    core.chat()
        .react(&thread, target, "key-0", false)
        .await
        .unwrap();
    core.idle().await.unwrap();
    core.chat()
        .react(&thread, target, "extra", true)
        .await
        .unwrap();
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 1,
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items[0].reactions.len(), 16);
    assert!(page.items[0]
        .reactions
        .iter()
        .any(|reaction| reaction.key == "extra"));
    core.shutdown().await.unwrap();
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

struct DelayedCarrier {
    started: Notify,
    release: Notify,
    attempts: AtomicUsize,
}

#[async_trait]
impl super::super::chat::CiphertextCarrier for DelayedCarrier {
    async fn deliver(
        &self,
        _: &super::super::chat::ChatCarrierEnvelope,
    ) -> Result<super::super::chat::CarrierReceipt, String> {
        if self.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
            self.started.notify_one();
            self.release.notified().await;
            Err("offline".into())
        } else {
            Ok(super::super::chat::CarrierReceipt::Delivered)
        }
    }
}

#[tokio::test]
async fn chat_send_returns_before_the_delivery_attempt_finishes() {
    use super::super::chat::{ChatMessageStatus, PeerChatOptions};
    use crate::social::{MemorySocialStore, OrderedPage};

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let carrier = Arc::new(DelayedCarrier {
        started: Notify::new(),
        release: Notify::new(),
        attempts: AtomicUsize::new(0),
    });
    let chat = PeerChatOptions::new(
        Arc::new(TestSeal(AtomicUsize::new(0))),
        Some(carrier.clone()),
    );
    let core = open(store, &network, signer, &clock, Some(chat));
    core.idle().await.unwrap();
    let thread = core.chat().open(&friend).await.unwrap();
    let id = timeout(Duration::from_secs(3), core.chat().send(&thread, "hello"))
        .await
        .expect("send waited for delivery")
        .unwrap();
    timeout(Duration::from_secs(3), carrier.started.notified())
        .await
        .unwrap();
    let page = OrderedPage::Before {
        cursor: None,
        limit: 1,
    };
    let message = core.chat().messages(&thread, page.clone()).await.unwrap();
    assert_eq!(message.items[0].id, id);
    assert_eq!(message.items[0].status, Some(ChatMessageStatus::Pending));
    carrier.release.notify_one();
    core.idle().await.unwrap();
    core.outbox_reachable(None);
    core.idle().await.unwrap();
    let message = core.chat().messages(&thread, page).await.unwrap();
    assert_eq!(message.items[0].status, Some(ChatMessageStatus::Delivered));

    carrier.attempts.store(0, Ordering::SeqCst);
    let bridge = crate::peer::PeerBridge::new(core);
    let sent = timeout(
        Duration::from_secs(3),
        bridge.call(
            "chat_send",
            serde_json::json!({ "thread": thread, "text": "over bridge", "replyTo": id }),
        ),
    )
    .await
    .expect("bridge send waited for delivery")
    .unwrap();
    timeout(Duration::from_secs(3), carrier.started.notified())
        .await
        .unwrap();
    let page = bridge
        .call(
            "chat_messages",
            serde_json::json!({ "thread": thread, "limit": 1 }),
        )
        .await
        .unwrap();
    assert_eq!(page["items"][0]["id"], sent);
    assert_eq!(page["items"][0]["status"], "pending");
    assert_eq!(page["items"][0]["reply"]["to"], id);
    assert_eq!(page["items"][0]["reply"]["state"], "held");
    assert!(page["items"][0]["reply"].get("quote").is_none());
    carrier.release.notify_one();
    let snapshot = bridge
        .call("snapshot", serde_json::Value::Null)
        .await
        .unwrap();
    assert_eq!(snapshot["reactions"], true);
    assert_eq!(
        bridge
            .call(
                "chat_react",
                serde_json::json!({
                    "thread": thread, "message": id, "key": "like", "on": true
                })
            )
            .await
            .unwrap(),
        serde_json::Value::Null
    );
    let page = bridge
        .call(
            "chat_messages",
            serde_json::json!({ "thread": thread, "limit": 5 }),
        )
        .await
        .unwrap();
    let parent = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .unwrap();
    assert_eq!(parent["reactions"][0]["key"], "like");
    bridge.shutdown().await.unwrap();
}

/// seals a welcome then the message for each of two devices of the friend.
struct TwoDeviceSeal;

#[async_trait]
impl super::super::chat::SealPort for TwoDeviceSeal {
    async fn seal(
        &self,
        to: &PeerKey,
        _: &str,
        _: &[u8],
        _: UnixMillis,
    ) -> Result<Vec<super::super::chat::ChatCarrierEnvelope>, String> {
        use super::super::chat::{ChatCarrierEnvelope, Ciphertext};
        Ok(["a", "b"]
            .into_iter()
            .zip([0, 2])
            .flat_map(|(device, at)| {
                (0..2).map(move |step| {
                    ChatCarrierEnvelope::new(
                        to.clone(),
                        device.into(),
                        at + step,
                        Ciphertext::from_sealed(vec![1]),
                    )
                })
            })
            .collect())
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

/// takes every item but the message to the device named in `refuse`.
struct RefusingCarrier(std::sync::Mutex<&'static str>);

#[async_trait]
impl super::super::chat::CiphertextCarrier for RefusingCarrier {
    async fn deliver(
        &self,
        envelope: &super::super::chat::ChatCarrierEnvelope,
    ) -> Result<super::super::chat::CarrierReceipt, String> {
        if envelope.device == *self.0.lock().unwrap() && envelope.out % 2 == 1 {
            Err("no device or relay took the item".into())
        } else {
            Ok(super::super::chat::CarrierReceipt::Delivered)
        }
    }
}

#[tokio::test]
async fn chat_counts_delivered_only_when_a_device_took_every_item_for_it() {
    use super::super::chat::{ChatMessageStatus, PeerChatOptions};
    use crate::social::{MemorySocialStore, OrderedPage};

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let carrier = Arc::new(RefusingCarrier(std::sync::Mutex::new("b")));
    let chat = PeerChatOptions::new(Arc::new(TwoDeviceSeal), Some(carrier.clone()));
    let core = open(store, &network, signer, &clock, Some(chat));
    core.idle().await.unwrap();
    let thread = core.chat().open(&friend).await.unwrap();
    let page = OrderedPage::Before {
        cursor: None,
        limit: 1,
    };

    core.chat()
        .send(&thread, "one device took it")
        .await
        .unwrap();
    core.idle().await.unwrap();
    let message = core.chat().messages(&thread, page.clone()).await.unwrap();
    assert_eq!(message.items[0].status, Some(ChatMessageStatus::Delivered));

    *carrier.0.lock().unwrap() = "a";
    core.chat()
        .send(&thread, "only the welcome went")
        .await
        .unwrap();
    core.idle().await.unwrap();
    let message = core.chat().messages(&thread, page).await.unwrap();
    assert_eq!(message.items[0].status, Some(ChatMessageStatus::Pending));
    let outbox = core.outbox().list(Default::default()).await.unwrap();
    assert!(outbox
        .items
        .iter()
        .any(|item| item.status == OutboxStatus::Waiting));
    core.shutdown().await.unwrap();
}

#[tokio::test]
async fn chat_viewing_and_mute_control_notifications() {
    use super::super::chat::{Ciphertext, PeerChatOptions};
    use crate::{
        inbox::read_model::{NotificationContext, PeerEvent},
        social::MemorySocialStore,
    };

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let seal = Arc::new(ReceivingSeal(
        std::sync::Mutex::new(friend.clone()),
        friend.clone(),
    ));
    let thread = super::super::pair_thread(signer.key(), &friend).unwrap();
    let core = open(
        store,
        &network,
        signer.clone(),
        &clock,
        Some(PeerChatOptions::new(seal.clone(), None)),
    );
    core.idle().await.unwrap();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let received = events.clone();
    let _subscription =
        core.subscribe_events(Arc::new(move |event| received.lock().unwrap().push(event)));
    let receive = |n: usize| {
        Ciphertext::from_sealed(
            serde_json::to_vec(&serde_json::json!({
                "v": 2, "kind": "text", "nonce": format!("{n:032x}"),
                "at": n, "text": format!("private {n}"),
            }))
            .unwrap(),
        )
    };
    core.notifications()
        .set_context(NotificationContext {
            focused: true,
            thread: None,
        })
        .await
        .unwrap();
    core.chat().receive(&receive(1)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 1);
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, PeerEvent::ChatSound { .. }))
            .count(),
        1
    );
    core.notifications()
        .set_context(NotificationContext {
            focused: true,
            thread: Some(thread.clone()),
        })
        .await
        .unwrap();
    core.chat().receive(&receive(2)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 0);
    core.notifications()
        .set_context(NotificationContext {
            focused: false,
            thread: Some(thread.clone()),
        })
        .await
        .unwrap();
    core.chat().mute(&thread, true).await.unwrap();
    assert!(core.chat().threads().await.unwrap()[0].muted);
    core.chat().receive(&receive(3)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 1);
    core.chat().mute(&thread, false).await.unwrap();
    assert!(!core.chat().threads().await.unwrap()[0].muted);
    core.chat().receive(&receive(4)).await.unwrap();
    core.chat().receive(&receive(5)).await.unwrap();
    core.idle().await.unwrap();
    let notifications: Vec<_> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            PeerEvent::Notification { notification } if notification.kind == "chat-message" => {
                Some(notification.clone())
            }
            _ => None,
        })
        .collect();
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0].actor.as_ref().unwrap().id, friend);
    assert_eq!(notifications[0].target.id, thread);
    assert_eq!(notifications[0].body.key, "inbox-notification-open");
    *seal.0.lock().unwrap() = signer.key().clone();
    core.chat().receive(&receive(6)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 3);
    let bridge = crate::peer::PeerBridge::new(core);
    bridge
        .call(
            "notifications_set_context",
            serde_json::json!({ "context": { "focused": true, "thread": thread } }),
        )
        .await
        .unwrap();
    bridge
        .call(
            "chat_mute",
            serde_json::json!({ "thread": thread, "on": true }),
        )
        .await
        .unwrap();
    let threads = bridge
        .call("chat_threads", serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(threads[0]["muted"], true);
    bridge.shutdown().await.unwrap();
}

#[tokio::test]
async fn chat_edits_and_deletes_rewrite_history_without_alerts_or_resurrection() {
    use super::super::chat::{Ciphertext, PeerChatOptions};
    use crate::{
        inbox::read_model::PeerEvent,
        social::{MemorySocialStore, OrderedPage, SocialStore},
    };

    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let seal = Arc::new(ReceivingSeal(
        std::sync::Mutex::new(friend.clone()),
        friend.clone(),
    ));
    let core = open(
        store.clone(),
        &network,
        signer.clone(),
        &clock,
        Some(PeerChatOptions::new(seal.clone(), None)),
    );
    core.idle().await.unwrap();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured = events.clone();
    let _subscription =
        core.subscribe_events(Arc::new(move |event| captured.lock().unwrap().push(event)));
    let receive =
        |body: serde_json::Value| Ciphertext::from_sealed(serde_json::to_vec(&body).unwrap());
    let send_text = |nonce: u8, at: i64, text: &str| {
        receive(serde_json::json!({
            "v": 2, "kind": "text", "nonce": format!("{nonce:032x}"),
            "at": at, "text": text,
        }))
    };
    let chat_id = |sender: &PeerKey, nonce: u8| {
        crate::peer::chat_id(sender, &format!("{nonce:032x}")).unwrap()
    };
    let thread = crate::peer::pair_thread(signer.key(), &friend).unwrap();
    core.notifications()
        .set_context(crate::inbox::read_model::NotificationContext {
            focused: true,
            thread: None,
        })
        .await
        .unwrap();

    let target = chat_id(&friend, 1);
    core.chat()
        .receive(&send_text(1, 1, "private original"))
        .await
        .unwrap();
    core.chat()
        .receive(&receive(serde_json::json!({
            "v": 2, "kind": "edit", "nonce": format!("{:032x}", 2),
            "at": 2, "of": format!("{:032x}", 1), "rev": 1, "text": "edited text",
        })))
        .await
        .unwrap();
    core.chat()
        .receive(&receive(serde_json::json!({
            "v": 2, "kind": "react", "nonce": format!("{:032x}", 3),
            "at": 3, "to": target, "key": "like", "on": true,
        })))
        .await
        .unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 1);
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| matches!(event, PeerEvent::ChatSound { .. }))
            .count(),
        1
    );
    core.chat()
        .receive(&receive(serde_json::json!({
            "v": 2, "kind": "delete", "nonce": format!("{:032x}", 4),
            "at": 4, "of": format!("{:032x}", 1),
        })))
        .await
        .unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 0);
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 50,
            },
        )
        .await
        .unwrap();
    let deleted = page
        .items
        .iter()
        .find(|message| message.id == target)
        .unwrap();
    assert_eq!(deleted.text, "");
    assert_eq!(
        deleted.deleted.as_ref().unwrap().scope,
        crate::peer::ChatDeleteScope::Everyone
    );
    assert!(deleted.edited.is_none());
    assert!(deleted.reactions.is_empty());
    let mut tx = store.begin().await.unwrap();
    let stored = tx
        .page_ordered(
            "chat_message",
            &thread,
            &OrderedPage::Before {
                cursor: None,
                limit: 50,
            },
        )
        .await
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == target)
        .unwrap();
    assert_eq!(stored.value["message"]["text"], "");
    assert!(!stored.value.to_string().contains("private original"));
    tx.rollback().await;

    let second_target = chat_id(&friend, 5);
    core.chat()
        .receive(&receive(serde_json::json!({
            "v": 2, "kind": "text", "nonce": format!("{:032x}", 6),
            "at": 6, "text": "reply", "reply": {
                "to": second_target, "quote": "untrusted quote"
            },
        })))
        .await
        .unwrap();
    let reply_id = chat_id(&friend, 6);
    let sounds_after_reply = events
        .lock()
        .unwrap()
        .iter()
        .filter(|event| matches!(event, PeerEvent::ChatSound { .. }))
        .count();
    core.chat()
        .receive(&receive(serde_json::json!({
            "v": 2, "kind": "delete", "nonce": format!("{:032x}", 7),
            "at": 7, "of": format!("{:032x}", 5),
        })))
        .await
        .unwrap();
    core.chat()
        .receive(&send_text(5, 5, "must never be stored"))
        .await
        .unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 1);
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 50,
            },
        )
        .await
        .unwrap();
    let reply = page
        .items
        .iter()
        .find(|message| message.id == reply_id)
        .unwrap();
    assert_eq!(
        reply.reply.as_ref().unwrap().state,
        Some(crate::peer::ChatReplyState::Deleted)
    );
    assert!(reply.reply.as_ref().unwrap().quote.is_none());
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| matches!(event, PeerEvent::ChatSound { .. }))
            .count(),
        sounds_after_reply
    );
    let mut tx = store.begin().await.unwrap();
    let stored = tx
        .page_ordered(
            "chat_message",
            &thread,
            &OrderedPage::Before {
                cursor: None,
                limit: 50,
            },
        )
        .await
        .unwrap();
    let tombstone = stored
        .iter()
        .find(|entry| entry.id == second_target)
        .unwrap();
    assert_eq!(tombstone.value["message"]["text"], "");
    assert!(!tombstone.value.to_string().contains("must never be stored"));
    tx.rollback().await;

    *seal.0.lock().unwrap() = signer.key().clone();
    core.chat()
        .receive(&send_text(8, 8, "sibling original"))
        .await
        .unwrap();
    let sounds_after_sibling = events
        .lock()
        .unwrap()
        .iter()
        .filter(|event| matches!(event, PeerEvent::ChatSound { .. }))
        .count();
    core.chat()
        .receive(&receive(serde_json::json!({
            "v": 2, "kind": "edit", "nonce": format!("{:032x}", 9),
            "at": 9, "of": format!("{:032x}", 8), "rev": 1, "text": "sibling edit",
        })))
        .await
        .unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 1);
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 50,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        page.items
            .iter()
            .find(|message| message.id == chat_id(signer.key(), 8))
            .unwrap()
            .text,
        "sibling edit"
    );
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| matches!(event, PeerEvent::ChatSound { .. }))
            .count(),
        sounds_after_sibling
    );
    core.shutdown().await.unwrap();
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
    assert!(
        items
            .iter()
            .any(|item| item.kind == "group-invite" && item.status == OutboxStatus::Delivered),
        "{items:?}"
    );
    assert!(
        items
            .iter()
            .any(|item| item.kind == "chat-message" && item.status == OutboxStatus::Delivered),
        "{items:?}"
    );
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

#[tokio::test]
async fn settlement_retries_conflicts_without_sending_twice() {
    use crate::social::{
        MemorySocialStore, OrderedEntry, OrderedPage, SocialScope, SocialSnapshot,
    };

    struct ConflictStore {
        inner: MemorySocialStore,
        conflicts: Arc<AtomicUsize>,
        injected: Arc<AtomicUsize>,
        kind: &'static str,
    }
    struct ConflictTx {
        inner: Box<dyn SocialTransaction>,
        conflicts: Arc<AtomicUsize>,
        injected: Arc<AtomicUsize>,
        kind: &'static str,
        matching_write: bool,
    }
    #[async_trait]
    impl SocialStore for ConflictStore {
        async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
            Ok(Box::new(ConflictTx {
                inner: self.inner.begin().await?,
                conflicts: self.conflicts.clone(),
                injected: self.injected.clone(),
                kind: self.kind,
                matching_write: false,
            }))
        }
    }
    #[async_trait]
    impl SocialTransaction for ConflictTx {
        async fn load(&mut self, scope: &SocialScope) -> Result<SocialSnapshot, SocialStoreError> {
            self.inner.load(scope).await
        }
        async fn load_opaque(
            &mut self,
            kind: &str,
            id: &RecordId,
            limits: RecordLimits,
        ) -> Result<Option<OpaqueSocialRecord>, SocialStoreError> {
            self.inner.load_opaque(kind, id, limits).await
        }
        async fn list_opaque(
            &mut self,
            kind: &str,
            limits: RecordLimits,
        ) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError> {
            self.inner.list_opaque(kind, limits).await
        }
        async fn compare_exchange_opaque(
            &mut self,
            kind: &str,
            id: &RecordId,
            expected: Option<u64>,
            next: OpaqueSocialRecord,
            limits: RecordLimits,
        ) -> Result<(), SocialStoreError> {
            self.matching_write |= kind == self.kind;
            self.inner
                .compare_exchange_opaque(kind, id, expected, next, limits)
                .await
        }
        async fn apply(&mut self, delta: SocialDelta) -> Result<(), SocialStoreError> {
            self.inner.apply(delta).await
        }
        async fn put_ordered(
            &mut self,
            kind: &str,
            stream: &str,
            entry: OrderedEntry,
        ) -> Result<bool, SocialStoreError> {
            self.inner.put_ordered(kind, stream, entry).await
        }
        async fn replace_ordered(
            &mut self,
            kind: &str,
            stream: &str,
            id: &str,
            value: serde_json::Value,
        ) -> Result<bool, SocialStoreError> {
            self.inner.replace_ordered(kind, stream, id, value).await
        }
        async fn page_ordered(
            &mut self,
            kind: &str,
            stream: &str,
            page: &OrderedPage,
        ) -> Result<Vec<OrderedEntry>, SocialStoreError> {
            self.inner.page_ordered(kind, stream, page).await
        }
        async fn commit(self: Box<Self>) -> Result<(), SocialStoreError> {
            if self.matching_write && self.conflicts.swap(0, Ordering::SeqCst) != 0 {
                self.inner.rollback_checked().await?;
                self.injected.fetch_add(1, Ordering::SeqCst);
                return Err(SocialStoreError::Conflict {
                    record_id: "injected".into(),
                });
            }
            self.inner.commit().await
        }
        async fn rollback(self: Box<Self>) {
            self.inner.rollback().await;
        }
        async fn rollback_checked(self: Box<Self>) -> Result<(), SocialStoreError> {
            self.inner.rollback_checked().await
        }
    }
    struct SendOnce {
        sends: AtomicUsize,
        conflicts: Arc<AtomicUsize>,
    }
    #[async_trait]
    impl OutboxKind for SendOnce {
        async fn send(&self, _: &OutboxItem) -> OutboxDelivery {
            self.sends.fetch_add(1, Ordering::SeqCst);
            self.conflicts.store(1, Ordering::SeqCst);
            OutboxDelivery::Accepted
        }
    }

    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let conflicts = Arc::new(AtomicUsize::new(0));
    let store = Arc::new(ConflictStore {
        inner: MemorySocialStore::new(signer.key().clone()).unwrap(),
        conflicts: conflicts.clone(),
        injected: Arc::new(AtomicUsize::new(0)),
        kind: STORAGE,
    });
    let core = open(store, &network, signer, &ManualClock::default(), None);
    core.idle().await.unwrap();
    let sender = Arc::new(SendOnce {
        sends: AtomicUsize::new(0),
        conflicts,
    });
    core.register_outbox_kind("app", sender.clone()).unwrap();
    core.idle().await.unwrap();
    let item = core
        .outbox()
        .enqueue(OutboxDraft {
            id: "conflict".into(),
            kind: "app".into(),
            target: Ed25519Signer::from_seed(&[2; 32]).key().clone(),
            payload_ref: "payload".into(),
            expires_at: None,
        })
        .await
        .unwrap();
    assert_eq!(item.status, OutboxStatus::Delivered);
    assert_eq!(sender.sends.load(Ordering::SeqCst), 1);
    assert_eq!(sender.conflicts.load(Ordering::SeqCst), 0);
    core.shutdown().await.unwrap();

    struct Carrier(SendOnce);
    #[async_trait]
    impl super::super::chat::CiphertextCarrier for Carrier {
        async fn deliver(
            &self,
            _: &super::super::chat::ChatCarrierEnvelope,
        ) -> Result<super::super::chat::CarrierReceipt, String> {
            self.0.sends.fetch_add(1, Ordering::SeqCst);
            self.0.conflicts.store(1, Ordering::SeqCst);
            Ok(super::super::chat::CarrierReceipt::Delivered)
        }
    }
    struct ConflictSeal {
        inner: TestSeal,
        conflicts: Arc<AtomicUsize>,
    }
    #[async_trait]
    impl super::super::chat::SealPort for ConflictSeal {
        async fn seal(
            &self,
            to: &PeerKey,
            kind: &str,
            content: &[u8],
            now: UnixMillis,
        ) -> Result<Vec<super::super::chat::ChatCarrierEnvelope>, String> {
            let result =
                super::super::chat::SealPort::seal(&self.inner, to, kind, content, now).await;
            self.conflicts.store(1, Ordering::SeqCst);
            result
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

    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let conflicts = Arc::new(AtomicUsize::new(0));
    let injected = Arc::new(AtomicUsize::new(0));
    let store = Arc::new(ConflictStore {
        inner: MemorySocialStore::new(signer.key().clone()).unwrap(),
        conflicts: conflicts.clone(),
        injected: injected.clone(),
        kind: "chat_out",
    });
    seed(store.as_ref(), Some((&friend, FriendDirection::Outbound))).await;
    let carrier = Arc::new(Carrier(SendOnce {
        sends: AtomicUsize::new(0),
        conflicts: conflicts.clone(),
    }));
    let seal = Arc::new(ConflictSeal {
        inner: TestSeal(AtomicUsize::new(0)),
        conflicts,
    });
    let chat = super::super::chat::PeerChatOptions::new(seal.clone(), Some(carrier.clone()));
    let core = open(store, &network, signer, &ManualClock::default(), Some(chat));
    core.idle().await.unwrap();
    let thread = core.chat().open(&friend).await.unwrap();
    core.chat().send(&thread, "hello").await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(
        core.outbox().list(Default::default()).await.unwrap().items[0].status,
        OutboxStatus::Delivered
    );
    assert_eq!(carrier.0.sends.load(Ordering::SeqCst), 1);
    assert_eq!(seal.inner.0.load(Ordering::SeqCst), 1);
    assert_eq!(injected.load(Ordering::SeqCst), 2);
    assert_eq!(carrier.0.conflicts.load(Ordering::SeqCst), 0);
    core.shutdown().await.unwrap();
}

#[test]
fn default_retry_schedule_steps_then_quarter_hours_then_hourly() {
    let schedule = RetrySchedule::default();
    let minute = 60_000;
    let delays: Vec<_> = (0..5).map(|index| schedule.delay(index, 0)).collect();
    assert_eq!(
        delays,
        [30_000, minute, 2 * minute, 5 * minute, 10 * minute]
    );
    assert_eq!(schedule.delay(5, 20 * minute), 15 * minute);
    assert_eq!(schedule.delay(99, DAY - 1), 15 * minute);
    assert_eq!(schedule.delay(99, DAY), 60 * minute);
    // the closed-form count matches a walk over attempts that each run on time.
    for range in [1, 30_001, 20 * minute, DAY, DAY + 1, 7 * DAY, 30 * DAY] {
        let (mut at, mut index, mut count) = (0, 0, 1);
        loop {
            at += schedule.delay(index, at);
            index += 1;
            if at >= range {
                break;
            }
            count += 1;
        }
        assert_eq!(schedule.attempts(range), count, "range {range}");
    }
}
