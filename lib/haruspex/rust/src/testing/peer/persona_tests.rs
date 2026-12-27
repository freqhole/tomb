use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};

use async_trait::async_trait;
use serde_json::json;

use super::*;
use crate::{
    friend::{FriendDirection, FriendEdge, FriendStatus},
    identity::Ed25519Signer,
    peer::{
        bootstrap::{Bootstrap, BootstrapOptions, BootstrapState},
        CarrierReceipt, ChatCarrierEnvelope, Ciphertext, OpenedChat, OpenedItem, PeerChatOptions,
        PeerOptions, SealPort, CHAT_CONTENT_TYPE,
    },
    social::{
        DeltaOperation, MemorySocialStore, Reachability, SenderProfile, SocialDelta, SocialRecord,
        SocialStore,
    },
    testing::peer::{
        cast_key, open_bootstrap_with_transport, CastName, LoopbackNetwork, ManualClock, SeqIds,
    },
};

async fn flush(engine: &PersonaEngine) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    engine.tx.send(Event::Barrier(tx)).unwrap();
    rx.await.unwrap();
}

async fn seeded_nancy(clock: Arc<ManualClock>) -> (Bootstrap, Arc<PeerCore>) {
    let network = LoopbackNetwork::default();
    seeded("nancy", CastName::Nancy, &network, clock).await
}

async fn seeded(
    name: &str,
    cast: CastName,
    network: &LoopbackNetwork,
    clock: Arc<ManualClock>,
) -> (Bootstrap, Arc<PeerCore>) {
    let mut options = BootstrapOptions::new("unused");
    options.memory = true;
    options.seed = Some(name.into());
    options.clock = Some(clock);
    options.chat = false;
    let bootstrap = open_bootstrap_with_transport(
        options,
        Arc::new(network.transport_for(cast_key(cast).clone())),
    )
    .await
    .unwrap();
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        panic!("expected ready")
    };
    (bootstrap, peer)
}

#[tokio::test]
async fn new_friend_request_is_answered_after_start() {
    let clock = Arc::new(ManualClock::default());
    let network = LoopbackNetwork::default();
    let (bot_bootstrap, bot) = seeded("fritzi", CastName::Fritzi, &network, clock.clone()).await;
    let (sender_bootstrap, sender) =
        seeded("rollo", CastName::Rollo, &network, clock.clone()).await;
    let mut persona = load_persona("nancy").unwrap();
    persona.chat = None;
    let engine = start_persona(
        bot.clone(),
        persona,
        clock,
        Arc::new(SeqIds::new("live")),
        PersonaOptions::default(),
    )
    .await
    .unwrap();
    sender.snapshot().await.unwrap();
    network.settle().await.unwrap();
    sender
        .add_friend(cast_key(CastName::Fritzi).clone(), None)
        .await
        .unwrap();
    network.settle().await.unwrap();
    let mut accepted = false;
    for _ in 0..500 {
        flush(&engine).await;
        if bot
            .snapshot()
            .await
            .unwrap()
            .social
            .pending_requests
            .iter()
            .any(|request| {
                request.from.key == *cast_key(CastName::Rollo)
                    && request.status == FriendRequestStatus::Accepted
            })
        {
            accepted = true;
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(accepted, "live request was not accepted");
    engine.close().await.unwrap();
    bot_bootstrap.shutdown().await.unwrap();
    sender_bootstrap.shutdown().await.unwrap();
}

async fn request_status(peer: &PeerCore) -> FriendRequestStatus {
    peer.snapshot()
        .await
        .unwrap()
        .social
        .pending_requests
        .into_iter()
        .find(|row| row.from.key == *cast_key(CastName::Fritzi))
        .unwrap()
        .status
        .clone()
}

#[tokio::test]
async fn shared_persona_request_policies_and_delays() {
    for (name, expected) in [
        ("nancy", FriendRequestStatus::Accepted),
        ("rollo", FriendRequestStatus::Rejected),
        ("fritzi", FriendRequestStatus::Pending),
        ("sluggo", FriendRequestStatus::Pending),
    ] {
        let clock = Arc::new(ManualClock::default());
        let (bootstrap, peer) = seeded_nancy(clock.clone()).await;
        let mut persona = load_persona(name).unwrap();
        persona.app_use = None;
        let engine = start_persona(
            peer.clone(),
            persona,
            clock.clone(),
            Arc::new(SeqIds::new(name)),
            PersonaOptions::default(),
        )
        .await
        .unwrap();
        flush(&engine).await;
        assert_eq!(request_status(&peer).await, expected, "{name}");
        if name == "sluggo" {
            clock.advance(29_999).unwrap();
            flush(&engine).await;
            assert_eq!(request_status(&peer).await, FriendRequestStatus::Pending);
            clock.advance(1).unwrap();
            flush(&engine).await;
            assert_eq!(request_status(&peer).await, FriendRequestStatus::Rejected);
        }
        engine.close().await.unwrap();
        bootstrap.shutdown().await.unwrap();
    }

    for close_first in [false, true] {
        let clock = Arc::new(ManualClock::default());
        let (bootstrap, peer) = seeded_nancy(clock.clone()).await;
        let mut persona = load_persona("sluggo").unwrap();
        persona.friend_request.as_mut().unwrap().decision = Some(CastPersonaDecision::Accept);
        let engine = start_persona(
            peer.clone(),
            persona,
            clock.clone(),
            Arc::new(SeqIds::new("accept")),
            PersonaOptions::default(),
        )
        .await
        .unwrap();
        flush(&engine).await;
        if close_first {
            engine.close().await.unwrap();
            clock.advance(30_000).unwrap();
            assert_eq!(request_status(&peer).await, FriendRequestStatus::Pending);
        } else {
            clock.advance(30_000).unwrap();
            flush(&engine).await;
            assert_eq!(request_status(&peer).await, FriendRequestStatus::Accepted);
            engine.close().await.unwrap();
        }
        bootstrap.shutdown().await.unwrap();
    }
}

struct TestSeal(PeerKey);

#[async_trait]
impl SealPort for TestSeal {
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
    async fn open(&self, sealed: &Ciphertext, _: UnixMillis) -> OpenedItem {
        OpenedItem {
            chats: vec![OpenedChat::new(
                self.0.clone(),
                self.0.clone(),
                CHAT_CONTENT_TYPE.into(),
                sealed.as_bytes().to_vec(),
            )],
            carry: vec![],
            taken: true,
        }
    }
}

async fn chat_peer(clock: Arc<ManualClock>) -> (Arc<PeerCore>, PeerKey, String) {
    let signer = Arc::new(Ed25519Signer::from_seed(&[21; 32]));
    let friend = Ed25519Signer::from_seed(&[22; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    let edge = FriendEdge::new(
        "friend",
        Some(friend.clone()),
        None,
        FriendStatus::Accepted,
        FriendDirection::Inbound,
        1,
    );
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(edge),
        }],
        ..Default::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let network = LoopbackNetwork::default();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "bot".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(signer.key().clone())),
        signer,
        clock,
        Arc::new(SeqIds::new("chat-peer")),
    );
    options.reachability = Reachability::Open;
    options.chat = Some(PeerChatOptions::new(
        Arc::new(TestSeal(friend.clone())),
        None,
    ));
    let peer = Arc::new(PeerCore::open(options).unwrap());
    let thread = peer.chat().open(&friend).await.unwrap();
    (peer, friend, thread)
}

async fn receive(peer: &PeerCore, n: u128, text: &str) {
    let body = json!({ "v": 2, "kind": "text", "nonce": format!("{n:032x}"), "at": 1700000000000_i64, "text": text });
    peer.chat()
        .receive(&Ciphertext::from_sealed(serde_json::to_vec(&body).unwrap()))
        .await
        .unwrap();
}

async fn sent(peer: &PeerCore, thread: &str, local: &PeerKey) -> Vec<String> {
    let mut messages: Vec<_> = peer
        .chat()
        .messages(
            thread,
            OrderedPage::Before {
                cursor: None,
                limit: 100,
            },
        )
        .await
        .unwrap()
        .items
        .into_iter()
        .filter(|message| &message.author == local)
        .collect();
    messages.sort_by_key(|message| message.sent_at);
    messages.into_iter().map(|message| message.text).collect()
}

#[tokio::test]
async fn shared_chat_cycle_triggers_and_owner_commands() {
    let clock = Arc::new(ManualClock::default());
    let (peer, friend, thread) = chat_peer(clock.clone()).await;
    let local = peer.snapshot().await.unwrap().social.local_peer;
    let mut persona = load_persona("fritzi").unwrap();
    persona.friend_request = None;
    let engine = start_persona(
        peer.clone(),
        persona,
        clock.clone(),
        Arc::new(SeqIds::new("cycle")),
        PersonaOptions::default(),
    )
    .await
    .unwrap();
    for (n, expected) in [
        "hi there!",
        "how's your day going?",
        "laughing",
        "heart",
        "hi there!",
    ]
    .into_iter()
    .enumerate()
    {
        clock.advance(1).unwrap();
        receive(&peer, n as u128 + 1, "hello").await;
        flush(&engine).await;
        assert_eq!(sent(&peer, &thread, &local).await.last().unwrap(), expected);
    }
    engine.close().await.unwrap();

    let mut persona = load_persona("nancy").unwrap();
    persona.friend_request = None;
    let options = PersonaOptions {
        owners: [friend.clone()].into(),
        ..Default::default()
    };
    let engine = start_persona(
        peer.clone(),
        persona,
        clock.clone(),
        Arc::new(SeqIds::new("commands")),
        options,
    )
    .await
    .unwrap();
    clock.advance(1).unwrap();
    receive(&peer, 10, "got a minute?").await;
    flush(&engine).await;
    assert_eq!(
        sent(&peer, &thread, &local).await.last().unwrap(),
        "always, what's up?"
    );
    clock.advance(1).unwrap();
    receive(&peer, 11, "/help").await;
    flush(&engine).await;
    assert!(sent(&peer, &thread, &local)
        .await
        .last()
        .unwrap()
        .contains("/reset"));
    clock.advance(1).unwrap();
    receive(&peer, 12, "/not-a-command").await;
    flush(&engine).await;
    assert!(sent(&peer, &thread, &local)
        .await
        .last()
        .unwrap()
        .contains("don't understand"));
    clock.advance(1).unwrap();
    receive(&peer, 13, "/mode noreply").await;
    flush(&engine).await;
    let before = sent(&peer, &thread, &local).await.len();
    clock.advance(1).unwrap();
    receive(&peer, 14, "hello").await;
    flush(&engine).await;
    assert_eq!(sent(&peer, &thread, &local).await.len(), before);
    clock.advance(1).unwrap();
    receive(&peer, 15, "/reset").await;
    flush(&engine).await;
    clock.advance(1).unwrap();
    receive(&peer, 16, "hello again").await;
    flush(&engine).await;
    assert_eq!(
        sent(&peer, &thread, &local).await.last().unwrap(),
        "hey! let's make a plan."
    );
    clock.advance(1).unwrap();
    receive(&peer, 17, "/status ready to play").await;
    flush(&engine).await;
    assert_eq!(
        peer.profile_get().await.unwrap().status.unwrap().text,
        "ready to play"
    );
    engine.close().await.unwrap();
    peer.shutdown().await.unwrap();
}

#[tokio::test]
async fn fixture_app_use_runs_only_on_clock_and_close_cancels() {
    let clock = Arc::new(ManualClock::default());
    let (bootstrap, peer) = seeded_nancy(clock.clone()).await;
    let mut persona = load_persona("rollo").unwrap();
    persona.friend_request = None;
    let refused = start_persona(
        peer.clone(),
        persona.clone(),
        clock.clone(),
        Arc::new(SeqIds::new("missing-app")),
        PersonaOptions::default(),
    )
    .await;
    assert!(matches!(refused, Err(error) if error.contains("necropolis/paint")));
    let count = Arc::new(AtomicUsize::new(0));
    let action_count = count.clone();
    let action: AppAction = Arc::new(move |_| {
        let count = action_count.clone();
        Box::pin(async move {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    });
    let mut options = PersonaOptions::default();
    options
        .app_actions
        .entry("necropolis".into())
        .or_default()
        .insert("paint".into(), action);
    let engine = start_persona(
        peer,
        persona,
        clock.clone(),
        Arc::new(SeqIds::new("apps")),
        options,
    )
    .await
    .unwrap();
    clock.advance(299_999).unwrap();
    flush(&engine).await;
    assert_eq!(count.load(Ordering::SeqCst), 0);
    clock.advance(1).unwrap();
    flush(&engine).await;
    assert_eq!(count.load(Ordering::SeqCst), 1);
    engine.close().await.unwrap();
    clock.advance(300_000).unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
    bootstrap.shutdown().await.unwrap();
}

#[tokio::test]
async fn fixture_emoji_no_reply_and_reaction_trigger() {
    let clock = Arc::new(ManualClock::default());
    let (peer, _, thread) = chat_peer(clock.clone()).await;
    let local = peer.snapshot().await.unwrap().social.local_peer;
    let mut persona = load_persona("sluggo").unwrap();
    persona.friend_request = None;
    let engine = start_persona(
        peer.clone(),
        persona,
        clock.clone(),
        Arc::new(SeqIds::new("emoji")),
        PersonaOptions::default(),
    )
    .await
    .unwrap();
    receive(&peer, 30, "hello").await;
    flush(&engine).await;
    assert_eq!(sent(&peer, &thread, &local).await, ["heart"]);
    clock.advance(1).unwrap();
    receive(&peer, 31, "nice find").await;
    flush(&engine).await;
    assert_eq!(sent(&peer, &thread, &local).await, ["heart", "heart"]);
    engine.close().await.unwrap();

    let mut persona = load_persona("rollo").unwrap();
    persona.friend_request = None;
    persona.app_use = None;
    let engine = start_persona(
        peer.clone(),
        persona,
        clock,
        Arc::new(SeqIds::new("silent")),
        PersonaOptions::default(),
    )
    .await
    .unwrap();
    receive(&peer, 32, "hello").await;
    flush(&engine).await;
    assert_eq!(sent(&peer, &thread, &local).await, ["heart", "heart"]);
    engine.close().await.unwrap();
    peer.shutdown().await.unwrap();
}

#[tokio::test]
async fn owner_scope_and_injected_host_actions() {
    let clock = Arc::new(ManualClock::default());
    let (peer, friend, thread) = chat_peer(clock.clone()).await;
    let local = peer.snapshot().await.unwrap().social.local_peer;
    let mut persona = load_persona("nancy").unwrap();
    persona.friend_request = None;
    let engine = start_persona(
        peer.clone(),
        persona.clone(),
        clock.clone(),
        Arc::new(SeqIds::new("unlisted-owner")),
        PersonaOptions {
            owners: [local.clone()].into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    receive(&peer, 40, "/help").await;
    flush(&engine).await;
    assert!(sent(&peer, &thread, &local)
        .await
        .last()
        .unwrap()
        .contains("can't verify"));
    engine.close().await.unwrap();

    let calls = Arc::new(Mutex::new(Vec::new()));
    let paint_calls = calls.clone();
    let paint: AppAction = Arc::new(move |args| {
        let calls = paint_calls.clone();
        Box::pin(async move {
            calls
                .lock()
                .unwrap()
                .push(format!("paint:{}", args["name"]));
            Ok(())
        })
    });
    let share_calls = calls.clone();
    let share: AppAction = Arc::new(move |_| {
        let calls = share_calls.clone();
        Box::pin(async move {
            calls.lock().unwrap().push("share".into());
            Ok(())
        })
    });
    let pauses = Arc::new(AtomicUsize::new(0));
    let resumes = Arc::new(AtomicUsize::new(0));
    let pause_count = pauses.clone();
    let resume_count = resumes.clone();
    let controls = HostControls {
        pause: Arc::new(move || {
            let count = pause_count.clone();
            Box::pin(async move {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }),
        resume: Arc::new(move || {
            let count = resume_count.clone();
            Box::pin(async move {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }),
    };
    let options = PersonaOptions {
        owners: [friend].into(),
        host_controls: Some(controls),
        app_actions: BTreeMap::from([(
            "wall-app".into(),
            BTreeMap::from([("paint".into(), paint), ("share".into(), share)]),
        )]),
    };
    let engine = start_persona(
        peer.clone(),
        persona,
        clock.clone(),
        Arc::new(SeqIds::new("host")),
        options,
    )
    .await
    .unwrap();
    for (n, text) in [
        (41, "/paint forest green"),
        (42, "/share-wall"),
        (43, "/offline 1s"),
    ] {
        clock.advance(1).unwrap();
        receive(&peer, n, text).await;
        flush(&engine).await;
    }
    assert_eq!(*calls.lock().unwrap(), ["paint:forest green", "share"]);
    assert_eq!(pauses.load(Ordering::SeqCst), 1);
    clock.advance(999).unwrap();
    flush(&engine).await;
    assert_eq!(resumes.load(Ordering::SeqCst), 0);
    clock.advance(1).unwrap();
    flush(&engine).await;
    assert_eq!(resumes.load(Ordering::SeqCst), 1);

    receive(&peer, 44, "/offline 1s").await;
    flush(&engine).await;
    receive(&peer, 45, "/online").await;
    flush(&engine).await;
    assert_eq!(resumes.load(Ordering::SeqCst), 2);
    clock.advance(1_000).unwrap();
    flush(&engine).await;
    assert_eq!(resumes.load(Ordering::SeqCst), 2);
    engine.close().await.unwrap();
    peer.shutdown().await.unwrap();
}
