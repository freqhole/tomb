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

struct ReceivingSeal(std::sync::Mutex<PeerKey>);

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
            serde_json::json!({ "thread": thread, "text": "over bridge" }),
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
    carrier.release.notify_one();
    bridge.shutdown().await.unwrap();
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
    let seal = Arc::new(ReceivingSeal(std::sync::Mutex::new(friend.clone())));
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
                "v": 1, "threadId": "thread", "messageId": format!("message-{n}"),
                "sentAt": n, "text": format!("private {n}"),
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
            thread: Some("thread".into()),
        })
        .await
        .unwrap();
    core.chat().receive(&receive(2)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 0);
    core.notifications()
        .set_context(NotificationContext {
            focused: false,
            thread: Some("thread".into()),
        })
        .await
        .unwrap();
    core.chat().mute("thread", true).await.unwrap();
    assert!(core.chat().threads().await.unwrap()[0].muted);
    core.chat().receive(&receive(3)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 1);
    core.chat().mute("thread", false).await.unwrap();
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
    assert_eq!(notifications[0].target.id, "thread");
    assert_eq!(notifications[0].body.key, "inbox-notification-open");
    *seal.0.lock().unwrap() = signer.key().clone();
    core.chat().receive(&receive(6)).await.unwrap();
    core.idle().await.unwrap();
    assert_eq!(core.chat().threads().await.unwrap()[0].unread, 3);
    let bridge = crate::peer::PeerBridge::new(core);
    bridge
        .call(
            "notifications_set_context",
            serde_json::json!({ "context": { "focused": true, "thread": "thread" } }),
        )
        .await
        .unwrap();
    bridge
        .call(
            "chat_mute",
            serde_json::json!({ "thread": "thread", "on": true }),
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
