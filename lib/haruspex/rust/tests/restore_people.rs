#![cfg(all(feature = "test-utils", feature = "backup"))]
//! a restore brings saved friends and joined apps back as waiting rows, and only each
//! counterpart's own verified answer turns its row into a live friend or joined app.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use haruspex::{
    backup::{open_file, parse_recovery_string, BackupScope},
    devices::{DeviceLimits, DeviceOpStore, MemoryDeviceOpStore},
    friend::FriendStatus,
    identity::{Ed25519Signer, PeerKey},
    peer::{
        bootstrap::{
            Bootstrap, BootstrapError, BootstrapMaterial, BootstrapOrigin, BootstrapPorts,
            BootstrapRuntime, BootstrapState, MemoryBootstrapStore, RestoreChoices,
        },
        CarrierReceipt, ChatCarrierEnvelope, ChatMessageStatus, Ciphertext, CiphertextCarrier,
        OpenedItem, OutboxFilter, OutboxStatus, PeerChatOptions, PeerCore, PeerDeviceOptions,
        PeerOptions, SealPort, Transport, PEER_CORE_APP,
    },
    record::{Envelope, Enveloped},
    social::{
        AppGrantBody, DeltaOperation, MemorySocialStore, OrderedPage, Scope, ScopedVerb,
        SenderProfile, SocialDelta, SocialRecord, SocialStore, UnixMillis, Verb,
    },
    testing::peer::{
        build_peer_world, cast_key, parse_scenario, CastName, CoreScenarioPeer, LoopbackNetwork,
        ManualClock, ScenarioEnv, ScenarioPeer, ScenarioStepper, SeqIds,
    },
};
use serde_json::{json, Value};

struct RestoreRuntime {
    network: LoopbackNetwork,
    clock: Arc<ManualClock>,
    /// the social store a restart opens again; the first start makes it.
    store: Mutex<Option<Arc<MemorySocialStore>>>,
    /// when set, chat seals and carries through a recording wire.
    wire: Option<Arc<Wire>>,
}

/// who a chat message was sealed or carried for.
#[derive(Default)]
struct Wire {
    sealed: Mutex<Vec<PeerKey>>,
    carried: Mutex<Vec<PeerKey>>,
}

impl Wire {
    fn sealed(&self) -> Vec<PeerKey> {
        self.sealed.lock().unwrap().clone()
    }

    fn carried(&self) -> Vec<PeerKey> {
        self.carried.lock().unwrap().clone()
    }
}

struct WireSeal(Arc<Wire>);

#[async_trait]
impl SealPort for WireSeal {
    async fn seal(
        &self,
        to: &PeerKey,
        _: &str,
        body: &[u8],
        _: UnixMillis,
    ) -> Result<Vec<ChatCarrierEnvelope>, String> {
        let mut sealed = self.0.sealed.lock().unwrap();
        sealed.push(to.clone());
        Ok(vec![ChatCarrierEnvelope::new(
            to.clone(),
            "device".into(),
            sealed.len() as u64,
            Ciphertext::from_sealed(body.to_vec()),
        )])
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

struct WireCarrier(Arc<Wire>);

#[async_trait]
impl CiphertextCarrier for WireCarrier {
    async fn deliver(&self, envelope: &ChatCarrierEnvelope) -> Result<CarrierReceipt, String> {
        self.0.carried.lock().unwrap().push(envelope.to.clone());
        Ok(CarrierReceipt::Delivered)
    }
}

#[async_trait]
impl BootstrapRuntime for RestoreRuntime {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError> {
        Ok([84; 32])
    }

    async fn start(
        &self,
        material: &BootstrapMaterial,
        transport: Option<Arc<dyn Transport>>,
    ) -> Result<PeerCore, BootstrapError> {
        let BootstrapOrigin::Recovered { profile } = &material.origin else {
            panic!("expected recovered material");
        };
        let signer = Arc::new(Ed25519Signer::from_seed(&material.key));
        let transport =
            transport.unwrap_or_else(|| Arc::new(self.network.transport_for(signer.key().clone())));
        let kept = self.store.lock().unwrap().clone();
        let store = match kept {
            Some(store) => store,
            None => {
                let store = Arc::new(MemorySocialStore::new(material.identity.clone()).unwrap());
                grant_peer_core(store.as_ref()).await;
                *self.store.lock().unwrap() = Some(store.clone());
                store
            }
        };
        let ops = Arc::new(MemoryDeviceOpStore::default());
        ops.add(&material.identity, &material.ops, &DeviceLimits::default())
            .await
            .unwrap();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: profile.name.clone(),
                bio: profile.bio.clone(),
                avatar: profile.avatar.clone(),
                accent: profile.accent,
            },
            store,
            transport,
            signer,
            self.clock.clone(),
            Arc::new(SeqIds::new("restored")),
        );
        options.devices = Some(PeerDeviceOptions::new(material.identity.clone(), ops));
        options.chat = self.wire.as_ref().map(|wire| {
            PeerChatOptions::new(
                Arc::new(WireSeal(wire.clone())),
                Some(Arc::new(WireCarrier(wire.clone()))),
            )
        });
        PeerCore::open(options).map_err(|error| BootstrapError::failed(error.to_string()))
    }
}

/// the friends dataset grant a real start (`grant_peer_core`) gives the peer core.
async fn grant_peer_core(store: &dyn SocialStore) {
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
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::AppGrant(grant),
        }],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

fn friends_with(nancy: &[&str], extra: &[Value]) -> String {
    let mut steps = Vec::new();
    for friend in nancy {
        steps.push(json!({"peer":"nancy","do":"addFriend","args":{"to":friend}}));
        steps.push(json!({"settle":true}));
        steps.push(json!({"peer":friend,"do":"acceptRequest","args":{"from":"nancy"}}));
        steps.push(json!({"settle":true}));
    }
    steps.extend_from_slice(extra);
    let mut peers = serde_json::Map::new();
    peers.insert("nancy".into(), json!({"knows": nancy}));
    for friend in nancy {
        peers.insert((*friend).into(), json!({"knows":["nancy"]}));
    }
    let mut cast = vec!["nancy"];
    cast.extend_from_slice(nancy);
    json!({"name":"restore-people","cast":cast,"peers":peers,"steps":steps}).to_string()
}

async fn world_after(scenario: &str) -> ScenarioEnv<CoreScenarioPeer> {
    let scenario = parse_scenario(scenario).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(step.ok, "step {}: {:?}", step.index, step.message);
    }
    world
}

async fn step(world: &ScenarioEnv<CoreScenarioPeer>, peer: CastName, command: &str, args: Value) {
    world
        .peer(peer)
        .unwrap()
        .run(command, args.as_object().unwrap())
        .await
        .unwrap();
    world.settle().await.unwrap();
}

fn base64url_decode(text: &str) -> Vec<u8> {
    data_encoding::BASE64URL_NOPAD
        .decode(text.as_bytes())
        .unwrap()
}

/// a full file of nancy's and its recovery code.
async fn export(world: &ScenarioEnv<CoreScenarioPeer>) -> (Vec<u8>, String) {
    let exported = world
        .peer(CastName::Nancy)
        .unwrap()
        .bridge(json!({"method": "backup_export_file", "params": {"scope": "full"}}))
        .await
        .unwrap();
    let value = &exported["value"];
    (
        base64url_decode(value["file"].as_str().unwrap()),
        value["recoveryCode"].as_str().unwrap().to_owned(),
    )
}

/// restores the file on a fresh device and lets every witness answer.
async fn restore(world: &ScenarioEnv<CoreScenarioPeer>, file: &[u8], code: &str) -> Arc<PeerCore> {
    Device::new(world, None).restore(world, file, code).await
}

/// a fresh install that can restore a file and later start again over the same stores.
struct Device {
    runtime: Arc<RestoreRuntime>,
    store: Arc<MemoryBootstrapStore>,
    clock: Arc<ManualClock>,
}

impl Device {
    fn new(world: &ScenarioEnv<CoreScenarioPeer>, wire: Option<Arc<Wire>>) -> Self {
        let clock = Arc::new(world.clock.clone());
        Self {
            runtime: Arc::new(RestoreRuntime {
                network: world.network.clone(),
                clock: clock.clone(),
                store: Mutex::new(None),
                wire,
            }),
            store: Arc::new(MemoryBootstrapStore::default()),
            clock,
        }
    }

    async fn ready(&self) -> (Bootstrap, Arc<PeerCore>) {
        let bootstrap = Bootstrap::new(BootstrapPorts::new(
            self.store.clone(),
            self.runtime.clone(),
            self.clock.clone(),
        ));
        bootstrap.open().await.unwrap();
        let peer = Self::peer(&bootstrap);
        (bootstrap, peer)
    }

    fn peer(bootstrap: &Bootstrap) -> Arc<PeerCore> {
        let BootstrapState::Ready { peer } = bootstrap.state() else {
            panic!("expected a ready peer");
        };
        peer
    }

    async fn restore(
        &self,
        world: &ScenarioEnv<CoreScenarioPeer>,
        file: &[u8],
        code: &str,
    ) -> Arc<PeerCore> {
        let bootstrap = Bootstrap::new(BootstrapPorts::new(
            self.store.clone(),
            self.runtime.clone(),
            self.clock.clone(),
        ));
        bootstrap.open().await.unwrap();
        bootstrap
            .restore_file(file, code, RestoreChoices::default())
            .await
            .unwrap();
        let peer = Self::peer(&bootstrap);
        settle(world, &peer).await;
        peer
    }
}

/// lets every witness answer; a silent one (a blocker keeps the stream open) waits out its
/// deadline on the manual clock.
/// lets every witness answer; a silent one (a blocker keeps its stream open) waits out its
/// deadline on the manual clock.
async fn settle(world: &ScenarioEnv<CoreScenarioPeer>, peer: &PeerCore) {
    for _ in 0..4 {
        let ticker = async {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                world.clock.advance(1_000).unwrap();
            }
        };
        tokio::select! {
            idle = peer.idle() => idle.unwrap(),
            () = ticker => {}
        }
        world.settle().await.unwrap();
    }
}

async fn friends(peer: &PeerCore) -> Vec<PeerKey> {
    let mut friends: Vec<PeerKey> = (peer.snapshot().await.unwrap().social.edges.into_iter())
        .filter(|edge| {
            edge.deleted_at.is_none()
                && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
        })
        .filter_map(|edge| edge.peer_key)
        .collect();
    friends.sort_by_key(|key| key.canonical_text().unwrap());
    friends
}

async fn waiting_friends(peer: &PeerCore) -> Vec<PeerKey> {
    peer.backup().waiting_people().await.unwrap().friends
}

fn key(name: CastName) -> PeerKey {
    cast_key(name).clone()
}

#[tokio::test]
async fn only_a_current_friend_comes_back_and_the_removed_and_blocked_stay_off() {
    let world = world_after(&friends_with(&["sluggo", "rollo", "fritzi"], &[])).await;
    let (file, code) = export(&world).await;
    step(
        &world,
        CastName::Rollo,
        "removeFriend",
        json!({"peer":"nancy"}),
    )
    .await;
    step(&world, CastName::Fritzi, "block", json!({"peer":"nancy"})).await;

    let peer = restore(&world, &file, &code).await;

    assert_eq!(friends(&peer).await, [key(CastName::Sluggo)]);
    let waiting = waiting_friends(&peer).await;
    assert!(!waiting.contains(&key(CastName::Sluggo)));
    // rollo's verified no drops its row; fritzi's block keeps fritzi silent, so it only waits.
    assert!(!waiting.contains(&key(CastName::Rollo)));
    // removed and blocked answer alike; neither comes back.
    for gone in [CastName::Rollo, CastName::Fritzi] {
        assert!(!friends(&peer).await.contains(&key(gone)));
    }
    // a restore never sends a friend request.
    assert!(peer
        .snapshot()
        .await
        .unwrap()
        .social
        .outbound_requests
        .is_empty());
}

#[tokio::test]
async fn an_offline_friend_waits_and_confirms_later_and_the_row_survives_a_new_file() {
    let world = world_after(&friends_with(&["sluggo"], &[])).await;
    let (file, code) = export(&world).await;
    world.network.set_online(cast_key(CastName::Sluggo), false);

    let peer = restore(&world, &file, &code).await;
    assert!(friends(&peer).await.is_empty());
    assert_eq!(waiting_friends(&peer).await, [key(CastName::Sluggo)]);

    // a later file keeps the unresolved row among its friends.
    let later = peer.backup().export_file(BackupScope::Small).await.unwrap();
    let text = later.recovery_code.unwrap_or(code.clone());
    let (code_bytes, _) = parse_recovery_string(&text).unwrap();
    let (_, payload) = open_file(&later.bytes, &code_bytes).unwrap();
    assert_eq!(
        payload["friends"],
        json!([{"peer": key(CastName::Sluggo).canonical_text().unwrap(), "status": "accepted"}])
    );

    world.network.set_online(cast_key(CastName::Sluggo), true);
    settle(&world, &peer).await;
    assert_eq!(friends(&peer).await, [key(CastName::Sluggo)]);
    assert!(waiting_friends(&peer).await.is_empty());
}

#[tokio::test]
async fn a_local_remove_or_block_while_waiting_drops_the_row_and_a_late_yes_cannot_revive_it() {
    let world = world_after(&friends_with(&["sluggo", "rollo"], &[])).await;
    let (file, code) = export(&world).await;
    for friend in [CastName::Sluggo, CastName::Rollo] {
        world.network.set_online(cast_key(friend), false);
    }
    let peer = restore(&world, &file, &code).await;
    assert_eq!(waiting_friends(&peer).await.len(), 2);

    peer.remove_friend(&key(CastName::Sluggo), false)
        .await
        .unwrap();
    peer.block(&key(CastName::Rollo)).await.unwrap();
    assert!(waiting_friends(&peer).await.is_empty());
    for friend in [CastName::Sluggo, CastName::Rollo] {
        world.network.set_online(cast_key(friend), true);
    }
    settle(&world, &peer).await;
    assert!(friends(&peer).await.is_empty());
    assert!(waiting_friends(&peer).await.is_empty());

    // importing the same file again cannot bring the dropped row back either.
    peer.backup().import_file(&file, &code).await.unwrap();
    settle(&world, &peer).await;
    assert!(friends(&peer).await.is_empty());
    assert!(waiting_friends(&peer).await.is_empty());
}

/// writes one message to `friend` and returns its thread and id.
async fn write(peer: &PeerCore, friend: CastName, text: &str) -> (String, String) {
    let thread = peer.chat().open(&key(friend)).await.unwrap();
    let id = peer.chat().send(&thread, text).await.unwrap();
    (thread, id)
}

async fn status_of(peer: &PeerCore, thread: &str, id: &str) -> Option<ChatMessageStatus> {
    let page = OrderedPage::Before {
        cursor: None,
        limit: 50,
    };
    let page = peer.chat().messages(thread, page).await.unwrap();
    page.items
        .into_iter()
        .find(|message| message.id == id)
        .unwrap()
        .status
}

async fn chat_outbox(peer: &PeerCore, friend: CastName) -> Vec<OutboxStatus> {
    let page = peer
        .outbox()
        .list(OutboxFilter {
            target: Some(key(friend)),
            ..OutboxFilter::default()
        })
        .await
        .unwrap();
    page.items
        .into_iter()
        .filter(|item| item.kind == "chat-message")
        .map(|item| item.status)
        .collect()
}

#[tokio::test]
async fn a_message_to_a_waiting_friend_stays_queued_across_a_restart_and_sends_once_they_confirm() {
    let world = world_after(&friends_with(&["sluggo"], &[])).await;
    let (file, code) = export(&world).await;
    world.network.set_online(cast_key(CastName::Sluggo), false);
    let wire = Arc::new(Wire::default());
    let device = Device::new(&world, Some(wire.clone()));
    let peer = device.restore(&world, &file, &code).await;
    assert_eq!(waiting_friends(&peer).await, [key(CastName::Sluggo)]);

    let (thread, id) = write(&peer, CastName::Sluggo, "still there?").await;
    peer.outbox_reachable(None);
    settle(&world, &peer).await;
    // nothing is sealed or handed to a carrier while the row waits.
    assert!(wire.sealed().is_empty());
    assert!(wire.carried().is_empty());
    assert_eq!(
        status_of(&peer, &thread, &id).await,
        Some(ChatMessageStatus::Pending)
    );

    // a restart keeps the queued message and still holds it back.
    peer.shutdown().await.unwrap();
    drop(peer);
    let (_bootstrap, peer) = device.ready().await;
    settle(&world, &peer).await;
    assert_eq!(waiting_friends(&peer).await, [key(CastName::Sluggo)]);
    assert_eq!(
        status_of(&peer, &thread, &id).await,
        Some(ChatMessageStatus::Pending)
    );
    assert!(!chat_outbox(&peer, CastName::Sluggo)
        .await
        .contains(&OutboxStatus::Cancelled));
    assert!(wire.carried().is_empty());

    world.network.set_online(cast_key(CastName::Sluggo), true);
    settle(&world, &peer).await;
    assert_eq!(friends(&peer).await, [key(CastName::Sluggo)]);
    assert_eq!(wire.carried(), [key(CastName::Sluggo)]);
    assert!(matches!(
        status_of(&peer, &thread, &id).await,
        Some(ChatMessageStatus::Sent | ChatMessageStatus::Delivered)
    ));
}

#[tokio::test]
async fn queued_messages_to_a_dropped_row_are_discarded_and_a_late_yes_sends_none() {
    let world = world_after(&friends_with(&["sluggo", "rollo", "fritzi"], &[])).await;
    let (file, code) = export(&world).await;
    // fritzi's answer will be a verified no.
    step(
        &world,
        CastName::Fritzi,
        "removeFriend",
        json!({"peer":"nancy"}),
    )
    .await;
    let friends_list = [CastName::Sluggo, CastName::Rollo, CastName::Fritzi];
    for friend in friends_list {
        world.network.set_online(cast_key(friend), false);
    }
    let wire = Arc::new(Wire::default());
    let peer = Device::new(&world, Some(wire.clone()))
        .restore(&world, &file, &code)
        .await;
    assert_eq!(waiting_friends(&peer).await.len(), 3);
    let mut written = Vec::new();
    for friend in friends_list {
        written.push(write(&peer, friend, "hello again").await);
    }

    peer.remove_friend(&key(CastName::Sluggo), false)
        .await
        .unwrap();
    peer.block(&key(CastName::Rollo)).await.unwrap();
    for friend in friends_list {
        world.network.set_online(cast_key(friend), true);
    }
    settle(&world, &peer).await;
    peer.outbox_reachable(None);
    settle(&world, &peer).await;

    assert!(friends(&peer).await.is_empty());
    assert!(waiting_friends(&peer).await.is_empty());
    assert!(wire.sealed().is_empty());
    assert!(wire.carried().is_empty());
    for ((thread, id), friend) in written.iter().zip(friends_list) {
        assert_eq!(
            status_of(&peer, thread, id).await,
            Some(ChatMessageStatus::Discarded),
            "{friend:?}"
        );
        let outbox = chat_outbox(&peer, friend).await;
        assert!(!outbox.is_empty());
        assert!(outbox
            .iter()
            .all(|status| *status == OutboxStatus::Cancelled));
    }
}

async fn joined_world(extra: &[Value]) -> ScenarioEnv<CoreScenarioPeer> {
    let mut steps = vec![
        json!({"peer":"nancy","do":"addFriend","args":{"to":"rollo"}}),
        json!({"settle":true}),
        json!({"peer":"rollo","do":"acceptRequest","args":{"from":"nancy"}}),
        json!({"settle":true}),
        json!({"peer":"nancy","do":"knock","args":{"to":"rollo","app":"garden","scope":{"kind":"resource","resourceId":"garden"}}}),
        json!({"settle":true}),
        json!({"peer":"rollo","do":"answerKnock","args":{"app":"garden","decision":"accept","role":"member"}}),
        json!({"settle":true}),
        json!({"advance":"1m"}),
    ];
    steps.extend_from_slice(extra);
    world_after(
        &json!({
            "name":"restore-people-apps",
            "cast":["nancy","rollo"],
            "peers":{
                "nancy":{"knows":["rollo"],"apps":{"garden":{"name":"garden","relay":"rollo"}}},
                "rollo":{"knows":["nancy"],"resourcePolicies":{"garden":{"v":1,"knock":"friends","memberInvites":false}}}
            },
            "steps":steps
        })
        .to_string(),
    )
    .await
}

fn joined(peer_apps: &[haruspex::peer::JoinedApp]) -> Vec<(PeerKey, String)> {
    (peer_apps.iter())
        .map(|app| (app.authority.clone(), app.app.clone()))
        .collect()
}

#[tokio::test]
async fn a_joined_app_comes_back_only_with_current_access() {
    let world = joined_world(&[]).await;
    let (file, code) = export(&world).await;
    let peer = restore(&world, &file, &code).await;
    assert_eq!(
        joined(&peer.snapshot().await.unwrap().joined_apps),
        [(key(CastName::Rollo), "garden".to_owned())]
    );
    assert!(peer
        .backup()
        .waiting_people()
        .await
        .unwrap()
        .apps
        .is_empty());
}

#[tokio::test]
async fn a_revoked_app_is_dropped_not_joined() {
    let world = joined_world(&[]).await;
    let (file, code) = export(&world).await;
    step(
        &world,
        CastName::Rollo,
        "removeMember",
        json!({"app":"garden","member":"nancy"}),
    )
    .await;
    let peer = restore(&world, &file, &code).await;
    assert!(peer.snapshot().await.unwrap().joined_apps.is_empty());
    assert!(peer
        .backup()
        .waiting_people()
        .await
        .unwrap()
        .apps
        .is_empty());
    // the friend is still one, and comes back on its own answer.
    assert_eq!(friends(&peer).await, [key(CastName::Rollo)]);
}

/// sends one friend-status request from `from` and returns the reply, if any.
async fn ask(world: &ScenarioEnv<CoreScenarioPeer>, from: &PeerKey, to: CastName) -> Option<Value> {
    let transport = world.network.transport_for(from.clone());
    let stream = transport.dial(cast_key(to)).await.unwrap();
    stream
        .send(
            serde_json::to_vec(
                &json!({"type":"haruspex:friend-status-request","v":1,"requestId":"forged"}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(1), stream.next_frame())
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .map(|frame| serde_json::from_slice::<Value>(&frame).unwrap());
    stream.close();
    world.settle().await.unwrap();
    reply
}

#[tokio::test]
async fn the_friend_status_query_answers_only_a_verified_recovered_device() {
    let world = world_after(&friends_with(&["sluggo", "rollo"], &[])).await;
    let (file, code) = export(&world).await;
    step(
        &world,
        CastName::Rollo,
        "removeFriend",
        json!({"peer":"nancy"}),
    )
    .await;

    // a stranger and nancy's own, never recovered, device get no answer.
    let stranger = Ed25519Signer::from_seed(&[83; 32]).key().clone();
    assert_eq!(ask(&world, &stranger, CastName::Sluggo).await, None);
    assert_eq!(
        ask(&world, &key(CastName::Nancy), CastName::Sluggo).await,
        None
    );

    let peer = restore(&world, &file, &code).await;
    let fresh = Ed25519Signer::from_seed(&[84; 32]).key().clone();
    let answer = ask(&world, &fresh, CastName::Sluggo).await.unwrap();
    assert_eq!(answer["stillFriends"], json!(true));
    assert_eq!(answer["requestId"], json!("forged"));
    // rollo removed nancy: the answer is a plain no, the same one a stranger or a block gets.
    let answer = ask(&world, &fresh, CastName::Rollo).await.unwrap();
    assert_eq!(answer["stillFriends"], json!(false));
    assert_eq!(friends(&peer).await, [key(CastName::Sluggo)]);
}
