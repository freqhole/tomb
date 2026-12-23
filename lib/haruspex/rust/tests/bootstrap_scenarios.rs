#![cfg(feature = "test-utils")]

use std::{
    fs,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering::SeqCst},
        Arc,
    },
    time::Duration,
};

use async_trait::async_trait;
use haruspex::{
    devices::{
        link::{ExistingDevicePhase, NewDevicePhase},
        DeviceLimits, DeviceOpStore, MemoryDeviceOpStore,
    },
    identity::Ed25519Signer,
    peer::{
        bootstrap::{
            Bootstrap, BootstrapError, BootstrapLink, BootstrapMaterial, BootstrapOrigin,
            BootstrapPorts, BootstrapRuntime, BootstrapState, BootstrapStore, CreateIdentityInput,
            MemoryBootstrapStore,
        },
        PeerBridge, PeerCore, PeerDeviceOptions, PeerOptions, Transport,
    },
    social::{ContactProfile, MemorySocialStore, SenderProfile},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Barrier;

fn cast_seed(name: &str) -> [u8; 32] {
    Sha256::digest(format!("haruspex-cast:{}", name.replace('.', ":"))).into()
}

#[derive(Default)]
struct Store {
    records: MemoryBootstrapStore,
    finds: AtomicUsize,
    writes: AtomicUsize,
}

#[async_trait]
impl BootstrapStore for Store {
    async fn find(&self) -> Result<Option<BootstrapMaterial>, BootstrapError> {
        self.finds.fetch_add(1, SeqCst);
        self.records.find().await
    }

    async fn create_if_absent(&self, material: &BootstrapMaterial) -> Result<(), BootstrapError> {
        self.writes.fetch_add(1, SeqCst);
        self.records.create_if_absent(material).await
    }
}

struct Runtime {
    key: [u8; 32],
    world: Arc<World>,
}

struct World {
    existing: BootstrapMaterial,
    store: Arc<Store>,
    clock: Arc<ManualClock>,
    network: LoopbackNetwork,
    generates: AtomicUsize,
    starts: AtomicUsize,
    start_failures: AtomicUsize,
    external_write: bool,
    race: Option<Barrier>,
}

impl World {
    fn new(setup: Setup, race: bool) -> Arc<Self> {
        Arc::new(Self {
            existing: BootstrapMaterial::created(
                cast_seed("nancy"),
                CreateIdentityInput::new("nancy"),
            )
            .unwrap(),
            store: Arc::default(),
            clock: Arc::default(),
            network: LoopbackNetwork::default(),
            generates: AtomicUsize::new(0),
            starts: AtomicUsize::new(0),
            start_failures: AtomicUsize::new(setup.start_failures),
            external_write: setup.external_write_on_generate,
            race: race.then(|| Barrier::new(2)),
        })
    }

    fn bootstrap(self: &Arc<Self>, key: [u8; 32]) -> Bootstrap {
        let runtime = Arc::new(Runtime {
            key,
            world: self.clone(),
        });
        let mut ports =
            BootstrapPorts::new(self.store.clone(), runtime.clone(), self.clock.clone());
        ports.link = Some(runtime);
        Bootstrap::new(ports)
    }

    async fn peer(
        &self,
        material: &BootstrapMaterial,
        transport: Option<Arc<dyn Transport>>,
    ) -> PeerCore {
        let signer = Arc::new(Ed25519Signer::from_seed(&material.key));
        let transport =
            transport.unwrap_or_else(|| Arc::new(self.network.transport_for(signer.key().clone())));
        let (profile, settings) = match &material.origin {
            BootstrapOrigin::Created { profile } => (
                SenderProfile {
                    name: profile.name.clone(),
                    bio: profile.bio.clone(),
                    avatar: profile.avatar.clone(),
                    accent: None,
                },
                profile.settings.as_ref(),
            ),
            BootstrapOrigin::Linked { bundle } => {
                let card: ContactProfile = serde_json::from_value(json!(bundle.profile)).unwrap();
                (
                    SenderProfile {
                        name: card.name,
                        bio: card.bio,
                        avatar: card.avatar,
                        accent: card.accent,
                    },
                    None,
                )
            }
            _ => panic!("unknown bootstrap material"),
        };
        let mut options = PeerOptions::new(
            profile,
            Arc::new(MemorySocialStore::new(material.identity.clone()).unwrap()),
            transport,
            signer,
            self.clock.clone(),
            Arc::new(SeqIds::new("bootstrap")),
        );
        if let Some(settings) = settings {
            options.reachability = settings.reachability.unwrap_or_default();
            options.initial_audience = settings.presence_audience.unwrap_or_default();
        }
        let ops = Arc::new(MemoryDeviceOpStore::default());
        ops.add(&material.identity, &material.ops, &DeviceLimits::default())
            .await
            .unwrap();
        options.devices = Some(PeerDeviceOptions::new(material.identity.clone(), ops));
        PeerCore::open(options).unwrap()
    }
}

#[async_trait]
impl BootstrapRuntime for Runtime {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError> {
        self.world.generates.fetch_add(1, SeqCst);
        if self.world.external_write {
            self.world
                .store
                .records
                .create_if_absent(&self.world.existing)
                .await
                .unwrap();
        }
        if let Some(race) = &self.world.race {
            race.wait().await;
        }
        Ok(self.key)
    }

    async fn start(
        &self,
        material: &BootstrapMaterial,
        transport: Option<Arc<dyn Transport>>,
    ) -> Result<PeerCore, BootstrapError> {
        self.world.starts.fetch_add(1, SeqCst);
        if self
            .world
            .start_failures
            .try_update(SeqCst, SeqCst, |n| n.checked_sub(1))
            .is_ok()
        {
            return Err(BootstrapError::failed("injected start failure"));
        }
        Ok(self.world.peer(material, transport).await)
    }
}

#[async_trait]
impl BootstrapLink for Runtime {
    async fn prepare(&self, key: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError> {
        Ok(Arc::new(self.world.network.transport_for(
            Ed25519Signer::from_seed(key).key().clone(),
        )))
    }
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Setup {
    stored: bool,
    external_write_on_generate: bool,
    start_failures: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    name: String,
    #[serde(default)]
    setup: Setup,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Step {
    Expect {
        expect: serde_json::Map<String, Value>,
    },
    Action(Action),
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Open {
        result: String,
    },
    Create {
        input: CreateIdentityInput,
        result: String,
        field: Option<String>,
    },
    RaceCreates {
        results: Vec<String>,
    },
    Connect {
        result: String,
    },
    Cancel {
        result: String,
    },
    CompleteLink {
        result: String,
    },
}

fn reason<T>(outcome: &Result<T, BootstrapError>) -> &str {
    outcome.as_ref().map_or_else(BootstrapError::code, |_| "ok")
}

async fn run(fixture: Fixture) {
    let world = World::new(
        fixture.setup,
        fixture
            .steps
            .iter()
            .any(|step| matches!(step, Step::Action(Action::RaceCreates { .. }))),
    );
    if fixture.setup.stored {
        world
            .store
            .records
            .create_if_absent(&world.existing)
            .await
            .unwrap();
    }
    let key = cast_seed("nancy.phone");
    let device = Ed25519Signer::from_seed(&key).key().clone();
    let bootstrap = world.bootstrap(key);
    let mut offer = None;
    for (index, step) in fixture.steps.into_iter().enumerate() {
        let at = format!("{} step {}", fixture.name, index + 1);
        match step {
            Step::Expect { expect } => {
                let material = world.store.records.find().await.unwrap();
                let mut actual = json!({
                    "finds": world.store.finds.load(SeqCst), "writes": world.store.writes.load(SeqCst),
                    "generates": world.generates.load(SeqCst), "starts": world.starts.load(SeqCst),
                    "stored": material.is_some(), "unchanged": json!(material) == json!(world.existing),
                    "offer": false, "temporaryDevice": false,
                    "ops": material.as_ref().map(|material| material.ops.iter().map(|op| op.statement.kind).collect::<Vec<_>>()),
                });
                let phase = match bootstrap.state() {
                    BootstrapState::Checking => "checking",
                    BootstrapState::Empty => "empty",
                    BootstrapState::Creating => "creating",
                    BootstrapState::Linking { offer: shown } => {
                        actual["offer"] = json!(shown
                            .as_ref()
                            .is_some_and(|shown| Some(&shown.text) == offer.as_ref()));
                        let probe = world
                            .network
                            .transport_for(world.existing.identity.clone())
                            .dial(&device)
                            .await;
                        if let Ok(stream) = &probe {
                            stream.close();
                        }
                        actual["temporaryDevice"] = json!(probe.is_ok());
                        "linking"
                    }
                    BootstrapState::Ready { peer } => {
                        let snapshot = peer.snapshot().await.unwrap();
                        actual["name"] = json!(snapshot.profile.card.name);
                        actual["bio"] = json!(snapshot.profile.card.bio);
                        actual["reachability"] = json!(snapshot.reachability);
                        actual["presenceAudience"] = json!(snapshot.audience);
                        actual["sameIdentity"] =
                            json!(material.as_ref().is_some_and(
                                |material| material.identity == snapshot.social.local_peer
                            ));
                        "ready"
                    }
                    BootstrapState::Failed { .. } => "failed",
                    _ => panic!("{at}: unknown state"),
                };
                actual["phase"] = json!(phase);
                for (field, expected) in expect {
                    assert_eq!(actual.get(&field), Some(&expected), "{at}: {field}");
                }
            }
            Step::Action(Action::Open { result }) => {
                assert_eq!(reason(&bootstrap.open().await), result, "{at}")
            }
            Step::Action(Action::Create {
                input,
                result,
                field,
            }) => {
                let outcome = bootstrap.create_identity(input).await;
                assert_eq!(reason(&outcome), result, "{at}");
                if let Some(field) = field {
                    assert_eq!(json!(outcome.unwrap_err())["field"], field, "{at}");
                }
            }
            Step::Action(Action::RaceCreates { mut results }) => {
                let other = world.bootstrap(cast_seed("sluggo"));
                other.open().await.unwrap();
                let (a, b) = tokio::join!(
                    bootstrap.create_identity(CreateIdentityInput::new("nancy")),
                    other.create_identity(CreateIdentityInput::new("sluggo")),
                );
                let mut actual = [reason(&a), reason(&b)];
                actual.sort();
                results.sort();
                assert_eq!(actual.as_slice(), results, "{at}");
            }
            Step::Action(Action::Connect { result }) => {
                let outcome = bootstrap.connect_existing().await;
                assert_eq!(reason(&outcome), result, "{at}");
                offer = outcome.ok();
            }
            Step::Action(Action::Cancel { result }) => {
                assert_eq!(reason(&bootstrap.cancel().await), result, "{at}");
                if offer.is_some() {
                    world.network.set_online(&device, true);
                    assert!(
                        world
                            .network
                            .transport_for(world.existing.identity.clone())
                            .dial(&device)
                            .await
                            .is_err(),
                        "{at}: temporary device still accepting"
                    );
                }
            }
            Step::Action(Action::CompleteLink { result }) => {
                let old = world.peer(&world.existing, None).await;
                let accepting = old
                    .link_new_device(offer.as_deref().unwrap(), None)
                    .unwrap();
                let mut state = bootstrap.subscribe();
                let mut existing = accepting.subscribe();
                {
                    let comparing = state.wait_for(|state| matches!(state, BootstrapState::Linking { offer: Some(offer) } if offer.phase == NewDevicePhase::ComparingCode)).await.unwrap();
                    assert!(
                        matches!(&*comparing, BootstrapState::Linking { offer: Some(offer) } if offer.words.is_some()),
                        "{at}: no comparison words"
                    );
                }
                existing
                    .wait_for(|state| state.phase == ExistingDevicePhase::ComparingCode)
                    .await
                    .unwrap();
                bootstrap.confirm_link(true).unwrap();
                assert!(accepting.confirm(true));
                let terminal = state
                    .wait_for(|state| {
                        matches!(
                            state,
                            BootstrapState::Ready { .. } | BootstrapState::Failed { .. }
                        )
                    })
                    .await
                    .unwrap();
                assert!(
                    matches!(
                        (&*terminal, result.as_str()),
                        (BootstrapState::Ready { .. }, "ok")
                            | (BootstrapState::Failed { .. }, "failed")
                    ),
                    "{at}"
                );
                assert_eq!(
                    existing
                        .wait_for(|state| matches!(
                            state.phase,
                            ExistingDevicePhase::Done | ExistingDevicePhase::Failed
                        ))
                        .await
                        .unwrap()
                        .phase,
                    ExistingDevicePhase::Done,
                    "{at}"
                );
            }
        }
    }
}

#[tokio::test]
async fn shared_bootstrap_scenarios() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/bootstrap");
    let mut paths: Vec<_> = fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    paths.sort();
    assert_eq!(paths.len(), 9);
    for path in paths {
        let fixture: Fixture = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(path.file_stem().unwrap().to_str().unwrap(), fixture.name);
        println!("{}", fixture.name);
        tokio::time::timeout(Duration::from_secs(5), run(fixture))
            .await
            .unwrap_or_else(|_| panic!("{} did not complete", path.display()));
    }
}

#[tokio::test]
async fn bootstrap_bridge_calls() {
    let world = World::new(Setup::default(), false);
    let bootstrap = world.bootstrap([22; 32]);
    bootstrap.open().await.unwrap();
    let bridge = PeerBridge::from_bootstrap(bootstrap);
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../fixtures/peer/bootstrap-calls.json")).unwrap();
    for case in cases {
        assert_eq!(
            bridge.handle(case["request"].clone()).await,
            case["reply"],
            "{}",
            case["request"]
        );
    }
}
