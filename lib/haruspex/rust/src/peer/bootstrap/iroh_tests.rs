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
    peer::{
        avatar::MemoryAvatarStore, Cancel, Clock, DialError, PeerCore, PeerDeviceOptions,
        PeerOptions, PeerSyncOptions, Stream, StreamHandler, Transport,
    },
    social::{FriendRequestStatus, MemorySocialStore},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::*;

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
    let seed = CastSeed::load(name.to_owned()).unwrap();
    let person = &seed.world.people[name];
    let settings = seed.world.settings[name];
    let mut profile = CreateIdentityInput::new(person.name.clone());
    profile.bio = Some(person.bio.clone());
    profile.settings = Some(BootstrapSettings {
        reachability: Some(settings.reachability),
        presence_audience: Some(settings.presence_audience),
    });
    let material = BootstrapMaterial::created(cast_secret(&person.seed), profile).unwrap();
    let social = Arc::new(MemorySocialStore::new(material.identity.clone()).unwrap());
    let identity = SenderProfile {
        name: person.name.clone(),
        bio: Some(person.bio.clone()),
        avatar: None,
        accent: Some(person.accent),
    };
    seed_social(
        &seed,
        social.as_ref(),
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
    PeerCore::open(options).unwrap()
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
    assert!(fresh_peer.sync_devices().await.is_err());
}

#[tokio::test]
async fn invalid_seed_tags_fail_before_any_friend_edge_is_stored() {
    let mut seed = CastSeed::load("nancy".to_owned()).unwrap();
    seed.world.friends[0].tags = vec![" ".to_owned()];
    let person = &seed.world.people["nancy"];
    let mut profile = CreateIdentityInput::new(person.name.clone());
    profile.bio = Some(person.bio.clone());
    let material = BootstrapMaterial::created(cast_secret(&person.seed), profile).unwrap();
    let store = MemorySocialStore::new(material.identity.clone()).unwrap();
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
        seed: Some(seed.clone()),
    };
    assert!(matches!(
        runtime.start(&material, None).await.err().unwrap(),
        BootstrapError::Failed { .. }
    ));

    let error = seed_social(&seed, &store, &material, &identity, &clock)
        .await
        .unwrap_err();
    assert!(matches!(error, BootstrapError::Failed { .. }));

    let peer = cast_peer(&seed.world.people["sluggo"]);
    let mut tx = store.begin().await.unwrap();
    let snapshot = tx.load(&cast_scope(material.identity, peer)).await.unwrap();
    tx.rollback().await;
    assert!(snapshot.edges.is_empty());
}
