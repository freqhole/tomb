use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex, RwLock,
};

use async_trait::async_trait;
use serde_json::json;

use super::*;
use crate::{
    friend::{FriendDirection, FriendEdge, FriendStatus},
    identity::Ed25519Signer,
    knock::{KnockStatus, MemoryKnockStore},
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
        cast_key, open_bootstrap_with_transport, world::FixtureResourceHost, CastName,
        LoopbackNetwork, ManualClock, SeqIds,
    },
    testing::world::cast_seed,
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
    options.seed = Some(cast_seed(name).unwrap());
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

async fn status_from(peer: &PeerCore, from: &PeerKey) -> FriendRequestStatus {
    peer.snapshot()
        .await
        .unwrap()
        .social
        .pending_requests
        .iter()
        .rfind(|row| row.from.key == *from)
        .unwrap()
        .status
        .clone()
}

/// the live friend edge status `peer` holds for `key`, if any.
async fn edge_status(peer: &PeerCore, key: &PeerKey) -> Option<&'static str> {
    peer.snapshot()
        .await
        .unwrap()
        .social
        .edges
        .into_iter()
        .find(|edge| edge.deleted_at.is_none() && edge.peer_key.as_ref() == Some(key))
        .map(|edge| edge.status.as_str())
}

#[tokio::test]
async fn shared_commands_manage_requests_and_route_director_calls() {
    let clock = Arc::new(ManualClock::default());
    let network = LoopbackNetwork::default();
    let (nancy_bootstrap, nancy) = seeded("nancy", CastName::Nancy, &network, clock.clone()).await;
    let (fritzi_bootstrap, fritzi) =
        seeded("fritzi", CastName::Fritzi, &network, clock.clone()).await;
    let (first_bootstrap, first) =
        seeded("sluggo", CastName::Sluggo, &network, clock.clone()).await;
    let (second_bootstrap, second) =
        seeded("rollo", CastName::Rollo, &network, clock.clone()).await;
    let owner = cast_key(CastName::Oona).clone();
    let nancy_persona = load_persona("nancy").unwrap();
    let fritzi_persona = load_persona("fritzi").unwrap();
    let sluggo_persona = load_persona("sluggo").unwrap();
    let rollo_persona = load_persona("rollo").unwrap();
    let nancy_key = nancy.snapshot().await.unwrap().social.local_peer;
    let fritzi_key = fritzi.snapshot().await.unwrap().social.local_peer;
    let sluggo_key = first.snapshot().await.unwrap().social.local_peer;
    let rollo_key = second.snapshot().await.unwrap().social.local_peer;
    let cast = Arc::new(RwLock::new(BTreeMap::from([
        (
            "fritzi".into(),
            PersonaCastMember {
                name: "fritzi".into(),
                key: fritzi_key.clone(),
                persona: fritzi_persona.clone(),
            },
        ),
        (
            "nancy".into(),
            PersonaCastMember {
                name: "nancy".into(),
                key: nancy_key.clone(),
                persona: nancy_persona.clone(),
            },
        ),
        (
            "sluggo".into(),
            PersonaCastMember {
                name: "sluggo".into(),
                key: sluggo_key.clone(),
                persona: sluggo_persona,
            },
        ),
        (
            "rollo".into(),
            PersonaCastMember {
                name: "rollo".into(),
                key: rollo_key.clone(),
                persona: rollo_persona,
            },
        ),
    ])));
    let target = start_persona(
        fritzi.clone(),
        fritzi_persona,
        clock.clone(),
        Arc::new(SeqIds::new("directed-fritzi")),
        PersonaOptions {
            owners: [owner.clone()].into(),
            cast: cast.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let target_commands = target.command_handle();
    let target_commands_for_director = target_commands.clone();
    let director: PersonaDirector = Arc::new(move |author, name, command| {
        let target_commands = target_commands_for_director.clone();
        Box::pin(async move {
            if name == "fritzi" {
                target_commands.run_command(author, command).await.map(Some)
            } else {
                Ok(None)
            }
        })
    });
    let source = start_persona(
        nancy.clone(),
        nancy_persona,
        clock.clone(),
        Arc::new(SeqIds::new("director-nancy")),
        PersonaOptions {
            owners: [owner.clone()].into(),
            cast,
            director: Some(director),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let source_commands = source.command_handle();

    // finish nancy's automatic answer to the seeded request before resetting the pair.
    flush(&source).await;
    network.settle().await.unwrap();
    nancy.remove_friend(&fritzi_key, true).await.unwrap();
    fritzi.remove_friend(&nancy_key, true).await.unwrap();
    network.settle().await.unwrap();
    first.add_friend(fritzi_key.clone(), None).await.unwrap();
    second.add_friend(fritzi_key.clone(), None).await.unwrap();
    nancy.add_friend(fritzi_key.clone(), None).await.unwrap();
    network.settle().await.unwrap();
    for requester in [&sluggo_key, &rollo_key, &nancy_key] {
        assert_eq!(
            status_from(&fritzi, requester).await,
            FriendRequestStatus::Pending,
            "{}",
            requester.canonical_text().unwrap()
        );
    }

    let who = source_commands
        .run_command(owner.clone(), "/who")
        .await
        .unwrap();
    assert!(who.contains("fritzi (mode cycle, friend requests never)"));
    assert!(who.contains("nancy (mode reply, friend requests accept)"));
    assert!(who.contains("rollo (mode noreply, friend requests decline)"));
    let requests = target_commands
        .run_command(owner.clone(), "/requests")
        .await
        .unwrap();
    assert!(requests.contains("sluggo"));
    assert!(requests.contains("rollo"));
    assert!(requests.contains("nancy"));
    assert!(target_commands
        .run_command(owner.clone(), "/approve sluggo")
        .await
        .unwrap()
        .contains("approved 1 friend request"));
    assert_eq!(
        status_from(&fritzi, &sluggo_key).await,
        FriendRequestStatus::Accepted
    );
    assert!(target_commands
        .run_command(owner.clone(), "/decline nancy")
        .await
        .unwrap()
        .contains("declined 1 friend request"));
    assert_eq!(
        status_from(&fritzi, &nancy_key).await,
        FriendRequestStatus::Rejected
    );
    let owner_text = owner.canonical_text().unwrap();
    let sent = source_commands
        .run_command(owner.clone(), &format!("/send-request {owner_text}"))
        .await
        .unwrap();
    assert!(sent.contains(&format!("sent a friend request to {owner_text}")));
    let state = source_commands
        .run_command(owner.clone(), "/state")
        .await
        .unwrap();
    assert!(state.contains("mode reply"));
    assert!(state.contains("next answer accept"));
    assert!(state.contains("outgoing 1"));
    assert!(source_commands
        .run_command(owner.clone(), "/requests")
        .await
        .unwrap()
        .contains("no pending friend requests"));
    let directed = source_commands
        .run_command(owner.clone(), "/cast fritzi approve all")
        .await
        .unwrap();
    assert!(directed.contains("fritzi says: hi there! i approved 1 friend request."));
    assert_eq!(
        status_from(&fritzi, &rollo_key).await,
        FriendRequestStatus::Accepted
    );
    let unknown = source_commands
        .run_command(owner.clone(), "/cast nowhere /help")
        .await
        .unwrap();
    assert!(unknown.contains("i don't know that cast member"));
    let not_enabled = source_commands
        .run_command(owner.clone(), "/cast fritzi /mode noreply")
        .await
        .unwrap();
    assert!(not_enabled.contains("i don't understand that command"));
    let unfriended = source_commands
        .run_command(owner.clone(), "/cast fritzi unfriend sluggo keep")
        .await
        .unwrap();
    assert!(unfriended.contains("fritzi says: "), "{unfriended}");
    assert!(unfriended.contains("i unfriended sluggo."), "{unfriended}");
    let blocked = source_commands
        .run_command(owner.clone(), "/cast fritzi /block rollo")
        .await
        .unwrap();
    assert!(blocked.contains("i blocked rollo."), "{blocked}");
    network.settle().await.unwrap();
    assert_eq!(edge_status(&fritzi, &sluggo_key).await, None);
    assert_eq!(edge_status(&first, &fritzi_key).await, None);
    assert_eq!(edge_status(&fritzi, &rollo_key).await, Some("blocked"));

    source.close().await.unwrap();
    target.close().await.unwrap();
    first_bootstrap.shutdown().await.unwrap();
    second_bootstrap.shutdown().await.unwrap();
    nancy_bootstrap.shutdown().await.unwrap();
    fritzi_bootstrap.shutdown().await.unwrap();
}

/// a peer with a knock store but no admin writer, already friends with `friends`; a `host`
/// also hosts the fixture `wall` app.
async fn knock_peer(
    network: &LoopbackNetwork,
    clock: &Arc<ManualClock>,
    seed: u8,
    name: &str,
    friends: &[PeerKey],
    host: bool,
) -> Arc<PeerCore> {
    let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
    let key = signer.key().clone();
    let store = Arc::new(MemorySocialStore::new(key.clone()).unwrap());
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: friends
            .iter()
            .map(|friend| DeltaOperation::Upsert {
                record: SocialRecord::FriendEdge(FriendEdge::new(
                    friend.canonical_text().unwrap(),
                    Some(friend.clone()),
                    None,
                    FriendStatus::Accepted,
                    FriendDirection::Inbound,
                    1,
                )),
            })
            .collect(),
        ..Default::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: name.into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(key)),
        signer,
        clock.clone(),
        Arc::new(SeqIds::new(format!("{name}-asks"))),
    );
    options.reachability = Reachability::Open;
    let knocks = Arc::new(MemoryKnockStore::default());
    if host {
        let policies = BTreeMap::from([("wall".to_owned(), Default::default())]);
        let host = FixtureResourceHost::new(
            &policies,
            &BTreeMap::new(),
            &BTreeMap::new(),
            knocks.clone(),
        )
        .unwrap();
        options.resource_host = Some(Arc::new(host));
    }
    options.knock_store = Some(knocks);
    Arc::new(PeerCore::open(options).unwrap())
}

#[tokio::test]
async fn host_answers_app_asks_by_name_without_an_admin_writer() {
    let clock = Arc::new(ManualClock::default());
    let network = LoopbackNetwork::default();
    let key = |seed: u8| Ed25519Signer::from_seed(&[seed; 32]).key().clone();
    let (nancy_key, sluggo_key, rollo_key) = (key(31), key(32), key(33));
    let friends = [sluggo_key.clone(), rollo_key.clone()];
    let nancy = knock_peer(&network, &clock, 31, "nancy", &friends, true).await;
    let sluggo = knock_peer(
        &network,
        &clock,
        32,
        "sluggo",
        std::slice::from_ref(&nancy_key),
        false,
    )
    .await;
    let rollo = knock_peer(
        &network,
        &clock,
        33,
        "rollo",
        std::slice::from_ref(&nancy_key),
        false,
    )
    .await;
    let owner = cast_key(CastName::Oona).clone();
    let roster = [("sluggo", sluggo_key), ("rollo", rollo_key)]
        .map(|(name, key)| {
            (
                name.to_owned(),
                PersonaCastMember {
                    name: name.into(),
                    key,
                    persona: load_persona(name).unwrap(),
                },
            )
        })
        .into();
    let mut persona = load_persona("nancy").unwrap();
    persona.friend_request = None;
    let host = start_persona(
        nancy.clone(),
        persona,
        clock.clone(),
        Arc::new(SeqIds::new("app-host-nancy")),
        PersonaOptions {
            owners: [owner.clone()].into(),
            cast: Arc::new(RwLock::new(roster)),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let commands = host.command_handle();
    for asker in [&sluggo, &rollo] {
        let scope = KnockScope::Resource {
            resource_id: "wall".into(),
            requested_role: None,
        };
        asker
            .access()
            .knock_for_app("wall", &nancy_key, scope, String::new())
            .await
            .unwrap();
    }
    network.settle().await.unwrap();
    let run = |text: &'static str| {
        let commands = commands.clone();
        let owner = owner.clone();
        async move { commands.run_command(owner, text).await.unwrap() }
    };
    for (text, expected) in [
        ("/deny-access wall rollo", "i denied 1 access request."),
        (
            "/deny-access wall rollo",
            "i don't have a matching access request.",
        ),
        (
            "/approve-access wall nobody",
            "i couldn't find that cast member or peer key.",
        ),
        ("/approve-access wall all", "i approved 1 access request."),
        ("/invite-link wall", "i don't manage wall."),
        ("/state", "asks out 0, joined apps none."),
    ] {
        let reply = run(text).await;
        assert!(reply.ends_with(expected), "{text}: {reply}");
    }
    let outcome = |peer: Arc<PeerCore>| async move {
        for _ in 0..200 {
            let snapshot = peer.snapshot().await.unwrap();
            let statuses = snapshot
                .knocks_out
                .iter()
                .map(|row| row.status)
                .collect::<Vec<_>>();
            if statuses != [KnockStatus::Pending] {
                return statuses;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        vec![KnockStatus::Pending]
    };
    assert_eq!(outcome(sluggo.clone()).await, [KnockStatus::Accepted]);
    assert_eq!(outcome(rollo.clone()).await, [KnockStatus::Denied]);
    host.close().await.unwrap();
    for peer in [nancy, sluggo, rollo] {
        peer.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn word_triggers_help_and_exact_owner_refusal_are_consistent() {
    let clock = Arc::new(ManualClock::default());
    let (peer, friend, thread) = chat_peer(clock.clone()).await;
    let local = peer.snapshot().await.unwrap().social.local_peer;
    let mut persona = load_persona("nancy").unwrap();
    persona.friend_request = None;
    let chat = persona.chat.as_mut().unwrap();
    chat.behavior = CastPersonaChatBehavior::NoReply;
    chat.triggers = Some(vec![CastPersonaTrigger {
        phrase: "hello".into(),
        match_kind: CastPersonaTriggerMatch::Word,
        reply: Some("whole word".into()),
        reaction: None,
    }]);
    let engine = start_persona(
        peer.clone(),
        persona.clone(),
        clock.clone(),
        Arc::new(SeqIds::new("word-trigger")),
        PersonaOptions {
            owners: [friend.clone()].into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    receive(&peer, 50, "please HELLO, friend").await;
    flush(&engine).await;
    assert_eq!(sent(&peer, &thread, &local).await, ["whole word"]);
    clock.advance(1).unwrap();
    receive(&peer, 51, "helpful people").await;
    flush(&engine).await;
    assert_eq!(sent(&peer, &thread, &local).await, ["whole word"]);
    clock.advance(1).unwrap();
    receive(&peer, 52, "could you help me?").await;
    flush(&engine).await;
    let response = sent(&peer, &thread, &local).await.pop().unwrap();
    assert!(response.contains("i understand:"));
    assert!(response.contains("/who"));
    engine.close().await.unwrap();
    peer.shutdown().await.unwrap();
}

async fn reacted(peer: &PeerCore, thread: &str, sender: &PeerKey, nonce: u128) -> Vec<String> {
    let id = crate::peer::chat_id(sender, &format!("{nonce:032x}")).unwrap();
    peer.chat()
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
        .find(|message| message.id == id)
        .unwrap()
        .reactions
        .into_iter()
        .map(|reaction| reaction.key)
        .collect()
}

#[tokio::test]
async fn reaction_sender_cap_and_key_validation() {
    let clock = Arc::new(ManualClock::default());
    let (peer, friend, thread) = chat_peer(clock).await;
    receive(&peer, 1, "parent").await;
    let target = crate::peer::chat_id(&friend, &format!("{:032x}", 1)).unwrap();
    for index in 0..16 {
        peer.chat()
            .react(&thread, &target, &format!("key-{index}"), true)
            .await
            .unwrap();
        peer.idle().await.unwrap();
    }
    let error = peer
        .chat()
        .react(&thread, &target, "extra", true)
        .await
        .unwrap_err();
    assert_eq!(error.code, crate::peer::ChatErrorCode::LimitReached);
    for key in ["", " ", "line\nbreak", &"x".repeat(65)] {
        let error = peer
            .chat()
            .react(&thread, &target, key, true)
            .await
            .unwrap_err();
        assert_eq!(error.code, crate::peer::ChatErrorCode::InvalidReaction);
    }
    peer.chat()
        .react(&thread, &target, "key-0", false)
        .await
        .unwrap();
    peer.idle().await.unwrap();
    peer.chat()
        .react(&thread, &target, "extra", true)
        .await
        .unwrap();
    let reactions = reacted(&peer, &thread, &friend, 1).await;
    assert_eq!(reactions.len(), 16);
    assert!(!reactions.contains(&"key-0".to_owned()));
    assert!(reactions.contains(&"extra".to_owned()));
    peer.shutdown().await.unwrap();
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
        if n == 2 || n == 3 {
            assert_eq!(
                reacted(&peer, &thread, &friend, n as u128 + 1).await,
                [expected]
            );
            assert_eq!(sent(&peer, &thread, &local).await.len(), 2);
        } else {
            assert_eq!(sent(&peer, &thread, &local).await.last().unwrap(), expected);
        }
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
    let (peer, friend, thread) = chat_peer(clock.clone()).await;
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
    assert_eq!(reacted(&peer, &thread, &friend, 30).await, ["heart"]);
    assert!(sent(&peer, &thread, &local).await.is_empty());
    clock.advance(1).unwrap();
    receive(&peer, 31, "nice find").await;
    flush(&engine).await;
    assert_eq!(reacted(&peer, &thread, &friend, 31).await, ["heart"]);
    assert!(sent(&peer, &thread, &local).await.is_empty());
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
    assert!(reacted(&peer, &thread, &friend, 32).await.is_empty());
    assert!(sent(&peer, &thread, &local).await.is_empty());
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
    let response = sent(&peer, &thread, &local).await.pop().unwrap();
    assert!(response.contains("i can't verify who the admin is, so i won't run that command."));
    assert!(response.contains(&friend.canonical_text().unwrap()));
    assert!(response.contains("start the cast with OWNER=<your key>"));
    let target = friend.canonical_text().unwrap();
    let redeem = format!("/redeem-invite {target} wall synthetic-invite-secret");
    let ask = format!("/ask-access {target} wall");
    for command in [&redeem, &ask] {
        assert!(engine
            .command_handle()
            .run_command(friend.clone(), command)
            .await
            .unwrap()
            .contains("won't run"));
    }
    engine.close().await.unwrap();

    let unavailable = start_persona(
        peer.clone(),
        persona.clone(),
        clock.clone(),
        Arc::new(SeqIds::new("missing-app-actions")),
        PersonaOptions {
            owners: [friend.clone()].into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    receive(&peer, 41, "/share-wall").await;
    flush(&unavailable).await;
    assert!(sent(&peer, &thread, &local)
        .await
        .last()
        .unwrap()
        .contains("sharing is not available yet"));
    clock.advance(1).unwrap();
    receive(&peer, 42, "/paint blue").await;
    flush(&unavailable).await;
    assert!(sent(&peer, &thread, &local)
        .await
        .last()
        .unwrap()
        .contains("painting is not available yet"));
    let handle = unavailable.command_handle();
    let reply = handle.run_command(friend.clone(), redeem).await.unwrap();
    assert!(reply.ends_with("i couldn't redeem that invite."));
    assert!(!reply.contains("synthetic-invite-secret"));
    assert!(handle
        .run_command(friend.clone(), ask)
        .await
        .unwrap()
        .ends_with("i couldn't ask for app access."));
    unavailable.close().await.unwrap();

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
        ..Default::default()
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
        (43, "/paint forest green"),
        (44, "/share-wall"),
        (45, "/offline 1s"),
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

    receive(&peer, 46, "/offline 1s").await;
    flush(&engine).await;
    receive(&peer, 47, "/online").await;
    flush(&engine).await;
    assert_eq!(resumes.load(Ordering::SeqCst), 2);
    clock.advance(1_000).unwrap();
    flush(&engine).await;
    assert_eq!(resumes.load(Ordering::SeqCst), 2);
    engine.close().await.unwrap();
    peer.shutdown().await.unwrap();
}
