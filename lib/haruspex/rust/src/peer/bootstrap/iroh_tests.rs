use std::{
    io,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;

use crate::{
    devices::{
        link::{ExistingDevicePhase, NewDevicePhase},
        DeviceLimits, DeviceOpStore, MemoryDeviceOpStore,
    },
    identity::{Ed25519Signer, PeerKey},
    inbox::{InboxItemDelivery, SocialInboxStore},
    peer::{
        avatar::MemoryAvatarStore, Cancel, Clock, DialError, PeerCore, PeerDeviceOptions,
        PeerOptions, PeerSyncOptions, StatusHandler, Stream, StreamHandler, Transport,
        TransportStatus,
    },
    protocol::GroupAnswer,
    social::{FriendRequestStatus, MemorySocialStore, RequestId, SocialLimits},
    testing::{
        peer::{LoopbackNetwork, ManualClock, SeqIds},
        world::{
            cast::{cast_group_id, cast_secret, parse_cast_world, CastCommandVocabulary, CastSeed},
            cast_seed,
            social::{cast_peer, cast_scope},
            social_graph::seed_social,
        },
    },
};

use super::*;

#[path = "iroh_tests/share_send_tests.rs"]
mod share_send;

#[test]
fn shared_persona_contract_parses_and_rejects_unknown_behavior_commands_and_durations() {
    use std::collections::BTreeSet;

    use serde_json::{json, Value};

    let world_json = include_str!("../../../fixtures/world/world.json");
    let vocabulary_json = include_str!("../../../fixtures/world/vocabulary.json");
    let world = parse_cast_world(world_json, vocabulary_json).unwrap();
    assert_eq!(world.personas.len(), world.people.len());
    assert!(world.seeds["welcome"].people.contains_key("agnes"));

    assert!(world.personas["nancy"].chat.is_some());

    let vocabulary: CastCommandVocabulary = serde_json::from_str(vocabulary_json).unwrap();
    let enabled = world
        .personas
        .values()
        .filter_map(|persona| persona.chat.as_ref()?.commands.as_ref())
        .flat_map(|commands| commands.enabled.iter().cloned())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        enabled,
        vocabulary.commands.keys().cloned().collect::<BTreeSet<_>>()
    );

    let mut delayed_accept: Value = serde_json::from_str(world_json).unwrap();
    delayed_accept["personas"]["sluggo"]["friendRequest"]["decision"] = json!("accept");
    assert!(parse_cast_world(&delayed_accept.to_string(), vocabulary_json).is_ok());

    let rejects = |mut update: Box<dyn FnMut(&mut Value)>| {
        let mut world: Value = serde_json::from_str(world_json).unwrap();
        update(&mut world);
        assert!(parse_cast_world(&world.to_string(), vocabulary_json).is_err());
    };
    rejects(Box::new(|world| {
        world["personas"]["nancy"]["chat"]["behavior"] = json!("random")
    }));
    rejects(Box::new(|world| {
        world["personas"]["nancy"]["chat"]["commands"]["enabled"]
            .as_array_mut()
            .unwrap()
            .push(json!("/not-registered"));
    }));
    rejects(Box::new(|world| {
        world["personas"]["sluggo"]["friendRequest"]["after"] = json!("0s")
    }));
    rejects(Box::new(|world| {
        world["personas"]["fritzi"]["presence"]["onlineFor"] = json!("1x")
    }));
    rejects(Box::new(|world| {
        world["personas"]["rollo"]["appUse"][0]["every"] = json!("999999999999999999d")
    }));
    rejects(Box::new(|world| {
        world["seeds"]["welcome"]["personas"]["agnes"]["friendRequest"] =
            json!({ "answer": "unknown" });
    }));
    rejects(Box::new(|world| {
        world["seeds"]["welcome"]["people"]["agnes"]["unexpected"] = json!(true);
    }));
}

#[cfg(feature = "seal")]
#[tokio::test]
async fn memory_bootstrap_opens_with_a_real_sealed_chat_port() {
    let mut options = BootstrapOptions::new("assembly-test");
    options.memory = true;
    let bootstrap = open_bootstrap(options).await.unwrap();
    bootstrap
        .create_identity(CreateIdentityInput::new("nancy"))
        .await
        .unwrap();
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        panic!("expected a ready peer");
    };
    let snapshot = peer.snapshot().await.unwrap();
    assert_eq!(snapshot.chat.seal_status, crate::peer::SealStatus::Ready);
}

#[tokio::test]
async fn test_transport_requires_a_matching_memory_cast() {
    use crate::testing::peer::{cast_key, open_bootstrap_with_transport, CastName};

    let network = LoopbackNetwork::default();
    let transport = Arc::new(network.transport_for(cast_key(CastName::Sluggo).clone()));
    let mut options = BootstrapOptions::new("unused-seed-data");
    options.memory = true;
    assert!(matches!(
        open_bootstrap_with_transport(options, transport.clone()).await,
        Err(BootstrapError::Failed { .. })
    ));

    let mut options = BootstrapOptions::new("unused-seed-data");
    options.memory = true;
    options.seed = Some(cast_seed("nancy").unwrap());
    assert!(matches!(
        open_bootstrap_with_transport(options, transport).await,
        Err(BootstrapError::Failed { .. })
    ));
}

#[cfg(feature = "seal")]
#[tokio::test]
async fn seeded_bootstraps_exchange_sealed_chat_through_loopback() {
    use crate::{
        peer::PeerBridge,
        testing::peer::{cast_key, open_bootstrap_with_transport, CastName},
    };
    use serde_json::json;
    use std::time::Duration;

    let network = LoopbackNetwork::default();
    let frames = network.tap();
    let clock = Arc::new(ManualClock::default());
    let mut peers = Vec::new();
    for name in [CastName::Nancy, CastName::Sluggo] {
        let mut options = BootstrapOptions::new("unused-seed-data");
        options.memory = true;
        options.seed = Some(cast_seed(name.as_str()).unwrap());
        options.clock = Some(clock.clone());
        options.ids = Some(Arc::new(SeqIds::new(name.as_str())));
        let transport = Arc::new(network.transport_for(cast_key(name).clone()));
        peers.push(
            open_bootstrap_with_transport(options, transport)
                .await
                .unwrap(),
        );
    }
    let [nancy, sluggo] = <[_; 2]>::try_from(peers).ok().unwrap();
    let BootstrapState::Ready { peer: nancy_peer } = nancy.state() else {
        panic!("nancy did not reach ready");
    };
    let BootstrapState::Ready { peer: sluggo_peer } = sluggo.state() else {
        panic!("sluggo did not reach ready");
    };
    let sender = PeerBridge::from_bootstrap(nancy.clone());
    let receiver = PeerBridge::from_bootstrap(sluggo.clone());
    let text = "a sealed message across seeded bootstraps";

    tokio::time::timeout(Duration::from_secs(10), async {
        nancy_peer.idle().await.unwrap();
        sluggo_peer.idle().await.unwrap();
        clock.advance(30_000).unwrap();
        network.settle().await.unwrap();
        let open = |friend: CastName| {
            json!({"method": "chat_open", "params": {
                "friend": cast_key(friend).canonical_text().unwrap()
            }})
        };
        let sent_thread = sender.handle(open(CastName::Sluggo)).await;
        let received_thread = receiver.handle(open(CastName::Nancy)).await;
        assert_eq!(sent_thread["ok"], true, "{sent_thread}");
        assert_eq!(received_thread["ok"], true, "{received_thread}");
        let sent = sender
            .handle(json!({"method": "chat_send", "params": {
                "thread": sent_thread["value"], "text": text
            }}))
            .await;
        assert_eq!(sent["ok"], true, "{sent}");
        loop {
            nancy_peer.idle().await.unwrap();
            sluggo_peer.idle().await.unwrap();
            network.settle().await.unwrap();
            let received = receiver
                .handle(json!({"method": "chat_messages", "params": {
                    "thread": received_thread["value"], "limit": 50
                }}))
                .await;
            assert_eq!(received["ok"], true, "{received}");
            if received["value"]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|message| {
                    message["id"] == sent["value"]
                        && message["author"] == json!(cast_key(CastName::Nancy))
                        && message["text"] == text
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        for (bridge, friend) in [(&sender, CastName::Sluggo), (&receiver, CastName::Nancy)] {
            let snapshot = bridge.handle(json!({"method": "snapshot"})).await;
            assert_eq!(snapshot["value"]["sealStatus"], "ready");
            assert!(
                snapshot["value"]["sealed"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| {
                        entry["peer"] == json!(cast_key(friend)) && entry["state"] == "ready"
                    }),
                "{snapshot}"
            );
        }
    })
    .await
    .expect("sealed chat did not arrive");
    {
        let frames = frames.lock().unwrap();
        let items = frames
            .iter()
            .filter_map(|frame| serde_json::from_slice::<serde_json::Value>(frame).ok())
            .flat_map(|value| value["items"].as_array().cloned().unwrap_or_default())
            .filter(|item| item["kind"] == "haruspex:mls")
            .collect::<Vec<_>>();
        assert!(!items.is_empty(), "no sealed item crossed the loopback");
        for item in items {
            let payload =
                crate::identity::signing::base64url_decode(item["payload"].as_str().unwrap())
                    .expect("sealed payload is not base64url");
            assert!(!payload
                .windows(text.len())
                .any(|part| part == text.as_bytes()));
        }
        assert!(frames.iter().all(|frame| {
            !frame
                .windows(text.len())
                .any(|part| part == text.as_bytes())
        }));
    }
    nancy.shutdown().await.unwrap();
    sluggo.shutdown().await.unwrap();
}

struct NeverStartingTransport {
    key: PeerKey,
    started: Arc<std::sync::atomic::AtomicBool>,
    online: Arc<std::sync::atomic::AtomicBool>,
    listeners: Arc<Mutex<Vec<StatusHandler>>>,
}

#[async_trait]
impl Transport for NeverStartingTransport {
    fn self_key(&self) -> &PeerKey {
        &self.key
    }

    async fn dial(&self, _: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        Err(DialError::new(
            crate::peer::DialErrorKind::Unreachable,
            Some("transport is connecting".to_owned()),
        ))
    }

    async fn start(&self) -> io::Result<()> {
        self.started
            .store(true, std::sync::atomic::Ordering::Release);
        self.online
            .store(true, std::sync::atomic::Ordering::Release);
        for listener in self.listeners.lock().unwrap().iter() {
            listener(TransportStatus::Online);
        }
        std::future::pending().await
    }

    fn status(&self) -> TransportStatus {
        if self.online.load(std::sync::atomic::Ordering::Acquire) {
            TransportStatus::Online
        } else {
            TransportStatus::Connecting
        }
    }

    fn subscribe_status(&self, listener: StatusHandler) -> Cancel {
        self.listeners.lock().unwrap().push(listener);
        Cancel::new(|| {})
    }

    fn on_stream(&self, _: StreamHandler) -> Cancel {
        Cancel::new(|| {})
    }
}

#[tokio::test]
async fn bridge_snapshot_returns_local_state_while_transport_start_never_resolves() {
    let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let online = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listeners = Arc::new(Mutex::new(Vec::new()));
    let changes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let network = LoopbackNetwork::default();
    let peer = seeded_peer_with(
        "nancy",
        &network,
        Arc::new(ManualClock::default()),
        Arc::new(Mutex::new(Vec::new())),
        false,
        |options| {
            let key = options.transport.self_key().clone();
            let started = started.clone();
            let online = online.clone();
            let listeners = listeners.clone();
            let changes = changes.clone();
            options.on_change = Some(Arc::new(move || {
                changes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }));
            options.transport = Arc::new(NeverStartingTransport {
                key,
                started,
                online,
                listeners,
            });
        },
    )
    .await;
    let bridge = crate::peer::PeerBridge::new(peer);
    let initial_changes = changes.load(std::sync::atomic::Ordering::Relaxed);
    let snapshot = tokio::time::timeout(std::time::Duration::from_secs(2), bridge.snapshot())
        .await
        .expect("snapshot waited for transport startup")
        .unwrap();

    assert_eq!(snapshot["name"], "nancy");
    assert_eq!(snapshot["connection"], "connecting");
    tokio::task::yield_now().await;
    assert!(started.load(std::sync::atomic::Ordering::Acquire));
    assert!(changes.load(std::sync::atomic::Ordering::Relaxed) > initial_changes);
    assert_eq!(bridge.snapshot().await.unwrap()["connection"], "online");
}

#[tokio::test]
async fn shutdown_before_scheduled_start_skips_transport_start() {
    let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let online = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listeners = Arc::new(Mutex::new(Vec::new()));
    let network = LoopbackNetwork::default();
    let peer = seeded_peer_with(
        "nancy",
        &network,
        Arc::new(ManualClock::default()),
        Arc::new(Mutex::new(Vec::new())),
        false,
        |options| {
            let key = options.transport.self_key().clone();
            options.transport = Arc::new(NeverStartingTransport {
                key,
                started: started.clone(),
                online: online.clone(),
                listeners: listeners.clone(),
            });
        },
    )
    .await;

    assert_eq!(
        peer.snapshot().await.unwrap().connection,
        TransportStatus::Connecting
    );
    peer.shutdown().await.unwrap();
    tokio::task::yield_now().await;

    assert!(!started.load(std::sync::atomic::Ordering::Acquire));
}

#[test]
fn endpoint_defaults_to_middens_n0_relays_and_pkarr_discovery() {
    let options = IrohEndpointOptions::default();
    let builder = format!("{:?}", endpoint_builder(&options, &[7; 32]));
    for relay in [
        "https://use1-1.relay.n0.iroh.link/",
        "https://usw1-1.relay.n0.iroh.link/",
        "https://euc1-1.relay.n0.iroh.link/",
        "https://aps1-1.relay.n0.iroh.link/",
    ] {
        assert!(builder.contains(relay), "missing relay {relay}");
    }
    assert!(builder.contains("PkarrPublisherBuilder"));
    assert!(builder.contains("PkarrResolverBuilder"));
}

#[test]
fn endpoint_overrides_relay_and_discovery_defaults_when_configured() {
    let discovery_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let callback_flag = Arc::clone(&discovery_called);
    let options = IrohEndpointOptions {
        relays: Some(vec!["https://relay.example/".parse().unwrap()]),
        discovery: Some(Arc::new(move |builder| {
            callback_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            builder
        })),
    };
    let builder = format!("{:?}", endpoint_builder(&options, &[7; 32]));
    assert!(discovery_called.load(std::sync::atomic::Ordering::SeqCst));
    assert!(builder.contains("https://relay.example/"));
    assert!(!builder.contains("relay.n0.iroh.link"));
    assert!(!builder.contains("PkarrPublisherBuilder"));
    assert!(!builder.contains("PkarrResolverBuilder"));
}

struct RecordingTransport {
    inner: Arc<dyn Transport>,
    messages: Arc<Mutex<Vec<String>>>,
}

struct RecordingStream {
    inner: Box<dyn Stream>,
    messages: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl Stream for RecordingStream {
    async fn send(&self, frame: Vec<u8>) -> io::Result<()> {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&frame) {
            if let Some(kind) = value.get("type").and_then(serde_json::Value::as_str) {
                self.messages.lock().unwrap().push(kind.to_owned());
            }
        }
        self.inner.send(frame).await
    }

    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>> {
        self.inner.next_frame().await
    }

    fn close(&self) {
        self.inner.close();
    }
}

#[async_trait]
impl Transport for RecordingTransport {
    fn self_key(&self) -> &PeerKey {
        self.inner.self_key()
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        Ok(Box::new(RecordingStream {
            inner: self.inner.dial(to).await?,
            messages: self.messages.clone(),
        }))
    }

    fn on_stream(&self, handler: StreamHandler) -> Cancel {
        self.inner.on_stream(handler)
    }
}

async fn seeded_peer(
    name: &str,
    network: &LoopbackNetwork,
    clock: Arc<ManualClock>,
    messages: Arc<Mutex<Vec<String>>>,
    sync: bool,
) -> PeerCore {
    seeded_peer_with(name, network, clock, messages, sync, |_| {}).await
}

async fn seeded_peer_with(
    name: &str,
    network: &LoopbackNetwork,
    clock: Arc<ManualClock>,
    messages: Arc<Mutex<Vec<String>>>,
    sync: bool,
    configure: impl FnOnce(&mut PeerOptions),
) -> PeerCore {
    seeded_peer_with_store(
        name,
        network,
        clock,
        messages,
        sync,
        |key| Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
        configure,
    )
    .await
}

async fn seeded_peer_with_store(
    name: &str,
    network: &LoopbackNetwork,
    clock: Arc<ManualClock>,
    messages: Arc<Mutex<Vec<String>>>,
    sync: bool,
    store: impl FnOnce(&PeerKey) -> Arc<dyn crate::social::SocialStore>,
    configure: impl FnOnce(&mut PeerOptions),
) -> PeerCore {
    let seed = CastSeed::load(name.to_owned()).unwrap();
    let person = &seed.world.people[name];
    let settings = seed.world.settings[name];
    let mut profile = CreateIdentityInput::new(person.name.clone());
    profile.bio = Some(person.bio.clone());
    profile.settings = Some(BootstrapSettings {
        reachability: Some(settings.reachability),
        presence_audience: Some(settings.presence_audience),
        requests: None,
    });
    let material = BootstrapMaterial::created(cast_secret(&person.seed), profile).unwrap();
    let social = store(&material.identity);
    grant_peer_core(social.as_ref()).await.unwrap();
    let identity = SenderProfile {
        name: person.name.clone(),
        bio: Some(person.bio.clone()),
        avatar: None,
        accent: Some(person.accent),
    };
    seed_social(
        &seed,
        social.clone(),
        &material,
        &identity,
        &(clock.clone() as Arc<dyn Clock>),
    )
    .await
    .unwrap();

    let signer = Arc::new(Ed25519Signer::from_seed(&material.key));
    let transport: Arc<dyn Transport> = Arc::new(RecordingTransport {
        inner: Arc::new(network.transport_for(material.identity.clone())),
        messages,
    });
    let mut options = PeerOptions::new(
        identity,
        social,
        transport,
        signer,
        clock.clone(),
        Arc::new(SeqIds::new(name)),
    );
    options.reachability = settings.reachability;
    options.initial_audience = settings.presence_audience;
    options.avatar_store = Arc::new(MemoryAvatarStore::default());
    let devices = Arc::new(MemoryDeviceOpStore::default());
    devices
        .add(&material.identity, &material.ops, &DeviceLimits::default())
        .await
        .unwrap();
    let mut device_options = PeerDeviceOptions::new(material.identity, devices);
    if sync {
        device_options.sync = Some(PeerSyncOptions::default());
    }
    options.devices = Some(device_options);
    configure(&mut options);
    PeerCore::open(options).unwrap()
}

#[tokio::test]
async fn shared_seed_and_share_intake_match_the_inbox() {
    use crate::{
        inbox::{InboxStore, InsertResult, ShareRecipient},
        peer::{InboxCommandError, InboxEntryState, ShareCounts, ShareDraft, ShareFilter},
        social::SocialLimitName,
    };
    use serde_json::{json, Value};

    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/peer/shares.json")).unwrap();
    let cast: Value =
        serde_json::from_str(include_str!("../../../fixtures/world/world.json")).unwrap();
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let delivered = Arc::new(Mutex::new(Vec::new()));
    let mut store = None;
    let nancy = seeded_peer_with(
        "nancy",
        &network,
        clock.clone(),
        messages.clone(),
        false,
        |options| {
            options.limits = SocialLimits::resolve([(
                SocialLimitName::Shares,
                fixture["send"]["shareLimit"].as_f64().unwrap(),
            )]);
        },
    )
    .await;
    let sluggo = seeded_peer_with(
        "sluggo",
        &network,
        clock.clone(),
        messages.clone(),
        false,
        |options| {
            store = Some(options.store.clone());
            let delivered = delivered.clone();
            options.notify = Some(Arc::new(move |item| delivered.lock().unwrap().push(item)));
        },
    )
    .await;
    let filters = ShareFilter::default();
    let counts = nancy.snapshot().await.unwrap().shares;
    assert_eq!(
        counts,
        ShareCounts {
            total: 2,
            unread: 2
        }
    );
    let seeded = nancy.shares().list(filters.clone()).await.unwrap();
    for spec in cast["shares"].as_array().unwrap() {
        assert!(seeded.items.iter().any(|item| {
            json!(item.app) == spec["app"] && item.summary.values["title"] == spec["title"]
        }));
    }
    assert_eq!(
        sluggo.snapshot().await.unwrap().shares,
        ShareCounts::default()
    );

    let cast_seed = CastSeed::load("nancy".into()).unwrap();
    let key = |name: &str| cast_peer(&cast_seed.world.people[name]);
    let draft = |recipients| {
        let mut input = fixture["draft"].clone();
        input["recipients"] = json!(recipients);
        serde_json::from_value::<ShareDraft>(input).unwrap()
    };
    let friend = |name| ShareRecipient::Friend { peer: key(name) };
    let group = ShareRecipient::Group {
        group: "group-record-club".into(),
    };
    let shares = nancy.shares();
    let before = messages.lock().unwrap().len();
    network.set_online(&key("sluggo"), false);
    let no_wire = shares
        .send(draft(vec![group.clone(), friend("sluggo")]))
        .await
        .unwrap_err();
    assert_eq!(no_wire.code(), fixture["send"]["noWire"]);
    assert_eq!(messages.lock().unwrap().len(), before);
    network.set_online(&key("sluggo"), true);
    assert_eq!(
        sluggo
            .shares()
            .send(draft(vec![group.clone()]))
            .await
            .unwrap_err()
            .code(),
        fixture["send"]["groupUnavailable"]
    );
    assert_eq!(
        shares
            .send(draft(vec![friend("fritzi")]))
            .await
            .unwrap_err()
            .code(),
        fixture["send"]["stranger"]
    );
    let capped = shares
        .send(draft(vec![group, friend("rollo")]))
        .await
        .unwrap_err();
    assert_eq!(capped.code(), fixture["send"]["tooMany"]);
    assert!(
        matches!(capped, crate::peer::ShareFailure::LimitReached(limit)
        if limit.limit == SocialLimitName::Shares && json!(limit.max) == fixture["send"]["shareLimit"] && limit.current == 2)
    );
    assert_eq!(nancy.snapshot().await.unwrap().outbox.pending, 0);
    let mut remote_draft = fixture["draft"].clone();
    remote_draft["recipients"] = json!([friend("sluggo"), friend("rollo")]);
    let reply = crate::peer::bridge_handle(
        &nancy,
        json!({"method":"shares_send","params":{"draft":remote_draft}}),
    )
    .await;
    assert_eq!(reply["error"]["code"], fixture["send"]["tooMany"]);
    assert_eq!(reply["error"]["limit"], "shares");
    assert_eq!(reply["error"]["max"], fixture["send"]["shareLimit"]);

    let expiry = clock.now().get() + fixture["receive"]["ttlMs"].as_i64().unwrap();
    let item: InboxItemDelivery = serde_json::from_value(json!({
        "source_item_id": fixture["receive"]["sourceItemId"], "kind": "share",
        "app": fixture["draft"]["appId"], "from": key("nancy"), "to": [key("sluggo")],
        "summary": fixture["draft"]["summary"], "open": [fixture["draft"]["payloadRef"]],
        "actions": ["open", "dismiss"], "expires_at": expiry, "ext": {}, "extra": {},
    }))
    .unwrap();
    let shares = sluggo.shares();
    assert_eq!(
        shares
            .receive(&key("fritzi"), item.clone())
            .await
            .unwrap_err()
            .code(),
        "invalid_share"
    );
    let mut stranger = item.clone();
    stranger.from = key("fritzi");
    assert_eq!(
        shares
            .receive(&stranger.from.clone(), stranger)
            .await
            .unwrap_err()
            .code(),
        fixture["send"]["stranger"]
    );
    let mut expired = item.clone();
    expired.expires_at = clock.now().get();
    assert_eq!(
        shares
            .receive(&key("nancy"), expired)
            .await
            .unwrap_err()
            .code(),
        "expired"
    );
    assert_eq!(
        shares.receive(&key("nancy"), item.clone()).await.unwrap(),
        InsertResult::Inserted
    );
    assert_eq!(
        shares.receive(&key("nancy"), item.clone()).await.unwrap(),
        InsertResult::Duplicate
    );
    let mut collision = item.clone();
    collision.summary.title.push_str(" changed");
    assert_eq!(
        shares
            .receive(&key("nancy"), collision)
            .await
            .unwrap_err()
            .code(),
        "invalid_share"
    );
    sluggo.idle().await.unwrap();
    let inbox = SocialInboxStore::for_peer(store.unwrap());
    let page = shares
        .list(ShareFilter {
            app: Some(item.app.clone()),
            unread: Some(true),
            ..filters.clone()
        })
        .await
        .unwrap();
    let row = &page.items[0];
    assert_eq!(json!(row.state), fixture["receive"]["states"][0]);
    let all_shares = || async { shares.list(filters.clone()).await.unwrap() };
    let state = |phase: usize| fixture["receive"]["states"][phase].clone();
    assert_eq!(
        sluggo.snapshot().await.unwrap().shares,
        ShareCounts {
            total: 1,
            unread: 1
        }
    );
    assert_eq!(
        delivered
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.kind == "share")
            .map(|event| &event.entry_id)
            .collect::<Vec<_>>(),
        [&row.id]
    );
    shares.mark_read(&row.id).await.unwrap();
    assert_eq!(json!(all_shares().await.items[0].state), state(1));
    sluggo.inbox().act(&row.id, "dismiss").await.unwrap();
    assert_eq!(all_shares().await.total, 0);
    assert_eq!(
        json!(
            shares
                .list(ShareFilter {
                    dismissed: Some(true),
                    ..filters.clone()
                })
                .await
                .unwrap()
                .items[0]
                .state
        ),
        state(2)
    );
    shares.restore(&row.id).await.unwrap();
    assert_eq!(json!(all_shares().await.items[0].state), state(3));
    assert_eq!(
        shares.restore(&row.id).await,
        Err(InboxCommandError::InvalidState)
    );
    assert_eq!(
        sluggo.inbox().act(&row.id, "open").await.unwrap().open,
        Some(item.open.clone())
    );

    let mut stored = inbox.get(&row.target.id).await.unwrap().unwrap();
    stored.envelope.id = "legacy-dismissed".into();
    stored.body.state = crate::inbox::InboxState::Dismissed;
    assert_eq!(
        inbox.insert_received(&stored).await.unwrap(),
        InsertResult::Inserted
    );
    let reply = crate::peer::bridge_handle(
        &sluggo,
        json!({"method":"shares_list","params":{"dismissed":true}}),
    )
    .await;
    assert_eq!(reply["value"]["items"][0]["id"], "item:legacy-dismissed");
    let reply = crate::peer::bridge_handle(
        &sluggo,
        json!({"method":"shares_restore","params":{"id":"item:legacy-dismissed"}}),
    )
    .await;
    assert_eq!(reply, json!({"ok":true,"value":{}}));
    assert!(all_shares()
        .await
        .items
        .iter()
        .all(|row| row.state == InboxEntryState::Read));
    assert_eq!(
        sluggo
            .inbox()
            .act("item:legacy-dismissed", "open")
            .await
            .unwrap()
            .open,
        Some(item.open)
    );
    clock
        .advance(fixture["receive"]["ttlMs"].as_i64().unwrap())
        .unwrap();
    assert_eq!(
        sluggo.snapshot().await.unwrap().shares,
        ShareCounts::default()
    );
    sluggo.idle().await.unwrap();
    assert_eq!(
        delivered
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.kind == "share")
            .count(),
        1
    );
    nancy.shutdown().await.unwrap();
    sluggo.shutdown().await.unwrap();
}

#[tokio::test]
async fn seeded_friends_are_online_without_request_exchange() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let nancy = seeded_peer("nancy", &network, clock.clone(), messages.clone(), false).await;
    let sluggo = seeded_peer("sluggo", &network, clock.clone(), messages.clone(), false).await;

    nancy.idle().await.unwrap();
    sluggo.idle().await.unwrap();
    clock.advance(30_000).unwrap();
    network.settle().await.unwrap();

    let nancy_snapshot = nancy.snapshot().await.unwrap();
    let sluggo_snapshot = sluggo.snapshot().await.unwrap();
    assert!(
        nancy_snapshot.online.contains(&sluggo_snapshot.device_key),
        "online={:?}, edges={:?}, findings={:?}, messages={:?}",
        nancy_snapshot.online,
        nancy_snapshot.social.edges,
        nancy_snapshot
            .findings
            .iter()
            .map(|finding| finding.code)
            .collect::<Vec<_>>(),
        messages.lock().unwrap()
    );
    assert!(
        sluggo_snapshot.online.contains(&nancy_snapshot.device_key),
        "online={:?}, edges={:?}, findings={:?}, messages={:?}",
        sluggo_snapshot.online,
        sluggo_snapshot.social.edges,
        sluggo_snapshot
            .findings
            .iter()
            .map(|finding| finding.code)
            .collect::<Vec<_>>(),
        messages.lock().unwrap()
    );
    assert!(messages.lock().unwrap().iter().all(|kind| !matches!(
        kind.as_str(),
        "friend-request" | "friend-accept" | "friend-reject"
    )));
    assert!(nancy_snapshot
        .social
        .outbound_requests
        .iter()
        .all(|request| request.body.status != FriendRequestStatus::Pending));
    assert!(sluggo_snapshot
        .social
        .outbound_requests
        .iter()
        .all(|request| request.body.status != FriendRequestStatus::Pending));
}

#[tokio::test]
async fn seeded_ignored_identity_suppresses_without_a_reply() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let sluggo = seeded_peer("sluggo", &network, clock.clone(), messages.clone(), false).await;
    let before = sluggo.snapshot().await.unwrap().social.pending_requests;
    assert!(before
        .iter()
        .all(|request| request.body.status != FriendRequestStatus::Pending));
    let fritzi = seeded_peer("fritzi", &network, clock, messages, false).await;
    fritzi
        .add_friend(sluggo.snapshot().await.unwrap().social.local_peer, None)
        .await
        .unwrap();
    network.settle().await.unwrap();
    let sluggo = sluggo.snapshot().await.unwrap();
    assert_eq!(sluggo.social.pending_requests, before);
    assert!(sluggo
        .findings
        .iter()
        .any(|finding| finding.code == "requests_suppressed" && finding.count == Some(1)));
    let fritzi = fritzi.snapshot().await.unwrap();
    assert!(fritzi.social.outbound_requests.iter().any(|request| {
        request.body.to.key == sluggo.social.local_peer
            && request.body.status == FriendRequestStatus::Pending
    }));
}

#[tokio::test]
async fn seeded_groups_match_vectors_and_accept_through_the_real_group_flow() {
    let seed = CastSeed::load("nancy".to_owned()).unwrap();
    let group_ids: std::collections::BTreeMap<String, String> =
        serde_json::from_str(include_str!("../../../fixtures/world/group-keys.json")).unwrap();
    assert_eq!(
        seed.world
            .groups
            .iter()
            .map(|group| (group.name.clone(), cast_group_id(&group.name)))
            .collect::<std::collections::BTreeMap<_, _>>(),
        group_ids
    );

    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let nancy = seeded_peer("nancy", &network, clock.clone(), messages.clone(), false).await;
    let sluggo = seeded_peer("sluggo", &network, clock.clone(), messages.clone(), false).await;
    let fritzi = seeded_peer("fritzi", &network, clock.clone(), messages.clone(), false).await;
    let rollo = seeded_peer("rollo", &network, clock.clone(), messages.clone(), false).await;

    let nancy_snapshot = nancy.snapshot().await.unwrap();
    let sluggo_snapshot = sluggo.snapshot().await.unwrap();
    let fritzi_snapshot = fritzi.snapshot().await.unwrap();
    let rollo_snapshot = rollo.snapshot().await.unwrap();
    assert_eq!(
        nancy_snapshot.groups.owned[0].body["groupId"],
        group_ids["record club"]
    );
    assert_eq!(
        nancy_snapshot.groups.invites[0].body["groupId"],
        group_ids["neighbors"]
    );
    assert_eq!(
        nancy_snapshot.groups.owned[0].body["card"]["name"],
        "record club"
    );
    assert_eq!(
        nancy_snapshot.groups.owned[0].body["members"][0],
        cast_peer(&seed.world.people["sluggo"])
            .canonical_text()
            .unwrap()
    );
    assert_eq!(
        sluggo_snapshot.groups.member_of[0].body["card"]["name"],
        "record club"
    );
    assert!(sluggo_snapshot.groups.member_of[0]
        .body
        .get("members")
        .is_none());
    assert_eq!(
        rollo_snapshot.groups.owned[0].body["card"]["name"],
        "neighbors"
    );
    assert!(fritzi_snapshot.groups.owned.is_empty());
    assert!(fritzi_snapshot.groups.member_of.is_empty());
    assert!(fritzi_snapshot.groups.invites.is_empty());
    assert!(messages
        .lock()
        .unwrap()
        .iter()
        .all(|kind| !kind.starts_with("haruspex:group-")));

    nancy.idle().await.unwrap();
    rollo.idle().await.unwrap();
    clock.advance(30_000).unwrap();
    network.settle().await.unwrap();
    let invite_id = nancy.snapshot().await.unwrap().groups.invites[0].body["inviteId"]
        .as_str()
        .unwrap()
        .to_owned();
    nancy
        .respond_to_group_invite(&invite_id, GroupAnswer::Accept)
        .await
        .unwrap();
    network.settle().await.unwrap();
    let rollo_group = rollo.snapshot().await.unwrap().groups.owned.remove(0);
    assert!(rollo_group.body["members"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!(cast_peer(&seed.world.people["nancy"])
            .canonical_text()
            .unwrap())));
    assert!(messages
        .lock()
        .unwrap()
        .contains(&"haruspex:group-reply".to_owned()));
}

struct LoopbackBootstrapLink {
    network: LoopbackNetwork,
    messages: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl BootstrapLink for LoopbackBootstrapLink {
    async fn prepare(&self, key: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError> {
        let signer = Ed25519Signer::from_seed(key);
        Ok(Arc::new(RecordingTransport {
            inner: Arc::new(self.network.transport_for(signer.key().clone())),
            messages: self.messages.clone(),
        }))
    }
}

#[tokio::test]
async fn linked_bootstrap_starts_sync_and_learns_existing_friends() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let existing = seeded_peer("nancy", &network, clock.clone(), messages.clone(), true).await;
    let existing_snapshot = existing.snapshot().await.unwrap();
    assert!(!existing_snapshot.social.edges.is_empty());

    let mut options = BootstrapOptions::new("unused-link-data");
    options.memory = true;
    let runtime = Arc::new(Runtime {
        options,
        clock: clock.clone(),
        seed: None,
    });
    let mut ports = BootstrapPorts::new(
        Arc::new(MemoryBootstrapStore::default()),
        runtime,
        clock.clone(),
    );
    ports.link = Some(Arc::new(LoopbackBootstrapLink {
        network: network.clone(),
        messages: messages.clone(),
    }));
    let bootstrap = Bootstrap::new(ports);
    bootstrap.open().await.unwrap();

    let offer = bootstrap.connect_existing().await.unwrap();
    let existing_link = existing.link_new_device(&offer, None).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let comparing = matches!(
                bootstrap.state(),
                BootstrapState::Linking {
                    offer: Some(ref offer)
                } if offer.phase == NewDevicePhase::ComparingCode
            );
            if comparing && existing_link.state().phase == ExistingDevicePhase::ComparingCode {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("linked peers did not reach code comparison");
    bootstrap.confirm_link(true).unwrap();
    assert!(existing_link.confirm(true));

    let new_peer = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let BootstrapState::Ready { peer } = bootstrap.state() {
                break peer;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("linked bootstrap did not become ready");
    let new_snapshot = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let snapshot = new_peer.snapshot().await.unwrap();
            if snapshot.social.edges.len() == existing_snapshot.social.edges.len() {
                break snapshot;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("new device did not learn the existing friend list");
    assert_eq!(
        new_snapshot.social.edges.len(),
        existing_snapshot.social.edges.len()
    );
    assert!(!new_snapshot.social.edges.is_empty());
    assert!(messages.lock().unwrap().iter().all(|kind| !matches!(
        kind.as_str(),
        "friend-request" | "friend-accept" | "friend-reject"
    )));

    let mut fresh_options = BootstrapOptions::new("unused-fresh-data");
    fresh_options.memory = true;
    fresh_options.clock = Some(clock);
    let fresh_bootstrap = open_bootstrap(fresh_options).await.unwrap();
    fresh_bootstrap
        .create_identity(CreateIdentityInput::new("fresh"))
        .await
        .unwrap();
    let BootstrapState::Ready { peer: fresh_peer } = fresh_bootstrap.state() else {
        panic!("fresh identity did not reach ready");
    };
    fresh_peer.sync_devices().await.unwrap();
}

#[tokio::test]
async fn created_identities_exchange_a_friend_request_through_bootstrap_start() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let mut peers = Vec::new();
    for name in ["alpha", "bravo"] {
        let mut options = BootstrapOptions::new("unused-created-data");
        options.memory = true;
        let runtime = Runtime {
            options,
            clock: clock.clone(),
            seed: None,
        };
        let material = BootstrapMaterial::created(
            runtime.generate().await.unwrap(),
            CreateIdentityInput::new(name),
        )
        .unwrap();
        let transport = LoopbackBootstrapLink {
            network: network.clone(),
            messages: Arc::default(),
        }
        .prepare(&material.key)
        .await
        .unwrap();
        let peer = runtime.start(&material, Some(transport)).await.unwrap();
        peers.push((material.identity, peer));
    }
    let [(alpha_key, alpha), (bravo_key, bravo)] = <[_; 2]>::try_from(peers).ok().unwrap();

    alpha.add_friend(bravo_key.clone(), None).await.unwrap();
    network.settle().await.unwrap();
    let request = bravo
        .snapshot()
        .await
        .unwrap()
        .social
        .pending_requests
        .remove(0);
    assert_eq!(request.body.from.key, alpha_key);
    bravo
        .accept_request(&alpha_key, &RequestId::new(request.envelope.id).unwrap())
        .await
        .unwrap();
    network.settle().await.unwrap();
    let edges = alpha.snapshot().await.unwrap().social.edges;
    assert!(edges
        .iter()
        .any(|edge| edge.status == crate::friend::FriendStatus::Accepted));

    #[cfg(feature = "seal")]
    {
        use crate::peer::PeerBridge;
        use serde_json::json;
        use std::time::Duration;

        let sender = PeerBridge::new(alpha);
        let receiver = PeerBridge::new(bravo);
        let sent_thread = sender
            .handle(json!({"method": "chat_open", "params": {"friend": bravo_key}}))
            .await;
        let received_thread = receiver
            .handle(json!({"method": "chat_open", "params": {"friend": alpha_key}}))
            .await;
        assert_eq!(sent_thread["ok"], true, "{sent_thread}");
        assert_eq!(received_thread["ok"], true, "{received_thread}");
        let sent = sender
            .handle(json!({"method": "chat_send", "params": {
                "thread": sent_thread["value"], "text": "hello"
            }}))
            .await;
        assert_eq!(sent["ok"], true, "{sent}");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                network.settle().await.unwrap();
                let received = receiver
                    .handle(json!({"method": "chat_messages", "params": {
                        "thread": received_thread["value"], "limit": 50
                    }}))
                    .await;
                let own = sender
                    .handle(json!({"method": "chat_messages", "params": {
                        "thread": sent_thread["value"], "limit": 50
                    }}))
                    .await;
                let arrived = received["value"]["items"].as_array().is_some_and(|items| {
                    items.iter().any(|message| message["id"] == sent["value"])
                });
                let delivered = own["value"]["items"].as_array().is_some_and(|items| {
                    items.iter().any(|message| {
                        message["id"] == sent["value"]
                            && matches!(message["status"].as_str(), Some("sent" | "delivered"))
                    })
                });
                if arrived && delivered {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("chat did not arrive after the friend request");
        sender.shutdown().await.unwrap();
        receiver.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn invalid_seed_tags_fail_before_any_friend_edge_is_stored() {
    let mut seed = CastSeed::load("nancy".to_owned()).unwrap();
    seed.world.friends[0].tags = vec![" ".to_owned()];
    let person = &seed.world.people["nancy"];
    let mut profile = CreateIdentityInput::new(person.name.clone());
    profile.bio = Some(person.bio.clone());
    let material = BootstrapMaterial::created(cast_secret(&person.seed), profile).unwrap();
    let store = Arc::new(MemorySocialStore::new(material.identity.clone()).unwrap());
    let identity = SenderProfile {
        name: person.name.clone(),
        bio: Some(person.bio.clone()),
        avatar: None,
        accent: Some(person.accent),
    };
    let clock: Arc<dyn Clock> = Arc::new(ManualClock::default());
    let mut options = BootstrapOptions::new("unused-seed-data");
    options.memory = true;
    let runtime = Runtime {
        options,
        clock: clock.clone(),
        seed: Some(Arc::new(seed.clone())),
    };
    assert!(matches!(
        runtime.start(&material, None).await.err().unwrap(),
        BootstrapError::Failed { .. }
    ));

    let error = seed_social(&seed, store.clone(), &material, &identity, &clock)
        .await
        .unwrap_err();
    assert!(matches!(error, BootstrapError::Failed { .. }));

    let peer = cast_peer(&seed.world.people["sluggo"]);
    let mut tx = store.begin().await.unwrap();
    let snapshot = tx.load(&cast_scope(material.identity, peer)).await.unwrap();
    tx.rollback().await;
    assert!(snapshot.edges.is_empty());
}

#[tokio::test]
async fn non_friend_seed_group_members_fail_before_any_group_record_is_written() {
    let mut seed = CastSeed::load("nancy".to_owned()).unwrap();
    seed.world.groups[0].members = vec!["fritzi".to_owned()];
    let person = &seed.world.people["nancy"];
    let material =
        BootstrapMaterial::created(cast_secret(&person.seed), CreateIdentityInput::new("nancy"))
            .unwrap();
    let store = Arc::new(MemorySocialStore::new(material.identity.clone()).unwrap());
    let identity = SenderProfile {
        name: person.name.clone(),
        bio: Some(person.bio.clone()),
        avatar: None,
        accent: Some(person.accent),
    };
    let clock: Arc<dyn Clock> = Arc::new(ManualClock::default());
    let mut options = BootstrapOptions::new("unused-seed-data");
    options.memory = true;
    let runtime = Runtime {
        options,
        clock: clock.clone(),
        seed: Some(Arc::new(seed.clone())),
    };
    assert!(runtime.start(&material, None).await.is_err());

    let error = seed_social(&seed, store.clone(), &material, &identity, &clock)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("not a friend of its owner"));
    let mut tx = store.begin().await.unwrap();
    assert!(tx
        .list_opaque("peer_group", crate::record::RecordLimits::DEFAULT)
        .await
        .unwrap()
        .is_empty());
    tx.rollback().await;
}

#[tokio::test]
async fn seeded_chat_history_and_read_markers_match_the_cast() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let nancy = seeded_peer("nancy", &network, clock.clone(), messages.clone(), false).await;
    let sluggo = seeded_peer("sluggo", &network, clock, messages, false).await;
    let chat = nancy.snapshot().await.unwrap().chat;
    let threads: Vec<_> = chat
        .threads
        .iter()
        .map(|thread| (thread.id.as_str(), thread.unread))
        .collect();
    assert_eq!(
        threads,
        [
            ("313bb7ce7c94497699133eebe7216278", 2),
            ("f329d1fc20ad25a4c352ada30c1ad751", 1)
        ]
    );
    assert_eq!(sluggo.snapshot().await.unwrap().chat.unread_total, 0);
}
