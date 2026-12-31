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
        let profile = match &material.origin {
            BootstrapOrigin::Created { profile } | BootstrapOrigin::Recovered { profile } => {
                SenderProfile {
                    name: profile.name.clone(),
                    bio: profile.bio.clone(),
                    avatar: profile.avatar.clone(),
                    accent: None,
                }
            }
            BootstrapOrigin::Linked { bundle } => {
                let card: ContactProfile = serde_json::from_value(json!(bundle.profile)).unwrap();
                SenderProfile {
                    name: card.name,
                    bio: card.bio,
                    avatar: card.avatar,
                    accent: card.accent,
                }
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
        draft: Option<haruspex::peer::ProfilePatch>,
    },
    Cancel {
        result: String,
    },
    CompleteLink {
        result: String,
        #[serde(rename = "existingName")]
        existing_name: Option<String>,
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
                        actual["accent"] = json!(snapshot.profile.card.accent);
                        actual["reachability"] = json!(snapshot.reachability);
                        actual["presenceAudience"] = json!(snapshot.audience);
                        actual["requests"] = json!(snapshot.settings.requests);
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
            Step::Action(Action::Connect { result, draft }) => {
                let outcome = bootstrap
                    .connect_existing_with_profile(draft.unwrap_or_default())
                    .await;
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
            Step::Action(Action::CompleteLink {
                result,
                existing_name,
            }) => {
                let old = world.peer(&world.existing, None).await;
                if let Some(name) = existing_name {
                    let mut patch = haruspex::peer::ProfilePatch::default();
                    patch.name = Some(name);
                    old.profile_update(patch).await.unwrap();
                }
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
    assert_eq!(paths.len(), 12);
    for path in paths {
        let stem = path.file_stem().unwrap().to_str().unwrap();
        let fixture: Fixture = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(stem, fixture.name);
        println!("{}", fixture.name);
        tokio::time::timeout(Duration::from_secs(5), run(fixture))
            .await
            .unwrap_or_else(|_| panic!("{} did not complete", path.display()));
    }
}

#[tokio::test]
async fn legacy_identity_reopens_with_its_first_run_answers() {
    let world = World::new(Setup::default(), false);
    let input = serde_json::from_value(json!({
        "name": "nancy",
        "settings": { "presenceAudience": "nobody", "reachability": "nobody", "requests": "not_allowed" },
    }))
    .unwrap();
    let material = BootstrapMaterial::created(cast_seed("nancy"), input).unwrap();
    // an identity created before the answers were stored: only the material carries them.
    world
        .store
        .records
        .create_if_absent(&material)
        .await
        .unwrap();
    let bootstrap = world.bootstrap(cast_seed("nancy.phone"));
    bootstrap.open().await.unwrap();
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        panic!("expected a ready peer");
    };
    let snapshot = peer.snapshot().await.unwrap();
    assert_eq!(
        json!([
            snapshot.audience,
            snapshot.reachability,
            snapshot.settings.requests
        ]),
        json!(["nobody", "nobody", "not_allowed"])
    );
}

#[tokio::test]
async fn bootstrap_bridge_calls() {
    let world = World::new(Setup::default(), false);
    let bootstrap = world.bootstrap([22; 32]);
    bootstrap.open().await.unwrap();
    let bridge = PeerBridge::from_bootstrap(bootstrap);
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../fixtures/peer/bootstrap-calls.json")).unwrap();
    for mut case in cases {
        // the shared fixture describes a build without file restore.
        if cfg!(feature = "backup") && case["reply"]["value"]["capabilities"].is_object() {
            case["reply"]["value"]["capabilities"]["restore"] = json!(true);
        }
        assert_eq!(
            bridge.handle(case["request"].clone()).await,
            case["reply"],
            "{}",
            case["request"]
        );
    }
}

#[cfg(feature = "backup")]
#[tokio::test]
async fn restore_from_a_file_recovers_the_identity_on_a_fresh_device() {
    use haruspex::{
        backup::BackupScope,
        peer::{bootstrap::RestoreChoices, RecoveryCodeStatus},
    };
    let home = World::new(Setup::default(), false);
    let nancy = home.bootstrap(cast_seed("nancy"));
    nancy.open().await.unwrap();
    nancy
        .create_identity(CreateIdentityInput::new("nancy"))
        .await
        .unwrap();
    let BootstrapState::Ready { peer } = nancy.state() else {
        panic!("expected a ready peer");
    };
    let identity = home.store.records.find().await.unwrap().unwrap().identity;
    let file = peer.backup().export_file(BackupScope::Small).await.unwrap();
    let code = file.recovery_code.clone().unwrap();
    // a newer code does not open the older file.
    let other = peer.backup().new_recovery_code().await.unwrap();

    let fresh = World::new(Setup::default(), false);
    let phone = fresh.bootstrap(cast_seed("nancy.phone"));
    phone.open().await.unwrap();
    let bridge = PeerBridge::from_bootstrap(phone.clone());
    let text = data_encoding::BASE64URL_NOPAD.encode(&file.bytes);
    let refused = bridge
        .handle(
            json!({"method": "bootstrap_restore_file", "params": {"file": text, "code": other}}),
        )
        .await;
    assert_eq!(refused["error"]["code"], "restore_refused", "{refused}");
    assert_eq!(refused["error"]["refusal"], "code_invalid", "{refused}");
    assert!(matches!(phone.state(), BootstrapState::Empty));
    assert_eq!(fresh.store.writes.load(SeqCst), 0);

    let preview = phone.preview_restore(&file.bytes, &code).await.unwrap();
    assert_eq!(
        (
            preview.identity.clone(),
            preview.name.as_str(),
            preview.used
        ),
        (identity.clone(), "nancy", false)
    );
    assert_eq!(fresh.store.writes.load(SeqCst), 0);

    let imported = phone
        .restore_file(&file.bytes, &code, RestoreChoices::default())
        .await
        .unwrap();
    assert_eq!((imported.scope, imported.threads), (BackupScope::Small, 0));
    let BootstrapState::Ready { peer: restored } = phone.state() else {
        panic!("expected a ready peer");
    };
    let material = fresh.store.records.find().await.unwrap().unwrap();
    assert!(matches!(material.origin, BootstrapOrigin::Recovered { .. }));
    assert_eq!(material.identity, identity);
    assert_eq!(restored.profile_get().await.unwrap().card.name, "nancy");
    let state = restored.backup().recovery_code().await.unwrap();
    assert_eq!(state.state, RecoveryCodeStatus::Used);
    assert_eq!(
        phone
            .restore_file(&file.bytes, &code, RestoreChoices::default())
            .await
            .unwrap_err(),
        BootstrapError::IdentityExists
    );
}

#[cfg(feature = "iroh")]
mod storage {
    use super::*;
    use haruspex::{
        open_bootstrap, peer::bootstrap::BootstrapOptions, peer::ProfilePatch,
        sqlite::DEFAULT_DB_FILENAME,
    };
    use sqlx::SqlitePool;

    const AVATAR: &str = "data:image/png;base64,AA==";

    #[tokio::test]
    async fn avatar_path_override_moves_only_the_avatar_store() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let avatars = root.path().join("pictures").join("avatars.db");
        let mut options = BootstrapOptions::new(&data);
        options.paths.avatars = Some(avatars.clone());
        let bootstrap = open_bootstrap(options).await.unwrap();
        bootstrap
            .create_identity(CreateIdentityInput::new("nancy"))
            .await
            .unwrap();
        let BootstrapState::Ready { peer } = bootstrap.state() else {
            panic!("expected a ready peer");
        };
        let mut patch = ProfilePatch::default();
        patch.name = Some("sluggo".into());
        patch.avatar = Some(Some(AVATAR.into()));
        peer.profile_update(patch).await.unwrap();

        assert!(data.join("iroh-secret-key").is_file());
        let default_path = data.join(DEFAULT_DB_FILENAME);
        assert!(default_path.is_file());
        assert!(avatars.is_file());
        let default = SqlitePool::connect(default_path.to_str().unwrap())
            .await
            .unwrap();
        let moved = SqlitePool::connect(avatars.to_str().unwrap())
            .await
            .unwrap();
        for (query, expected) in [
            ("SELECT count(*) FROM device_ops", (1, 0)),
            (
                "SELECT count(*) FROM social_records WHERE record_kind = 'own_profile'",
                (1, 0),
            ),
            ("SELECT count(*) FROM peer_avatars", (0, 1)),
        ] {
            let default_count: i64 = sqlx::query_scalar(query).fetch_one(&default).await.unwrap();
            let moved_count: i64 = sqlx::query_scalar(query).fetch_one(&moved).await.unwrap();
            assert_eq!((default_count, moved_count), expected, "{query}");
        }
    }

    #[tokio::test]
    async fn first_run_accent_and_avatar_persist_across_reopen() {
        let root = tempfile::tempdir().unwrap();
        let bootstrap = open_bootstrap(BootstrapOptions::new(root.path()))
            .await
            .unwrap();
        let mut invalid = CreateIdentityInput::new("nancy");
        invalid.accent = Some(i64::MAX);
        assert!(matches!(
            bootstrap.create_identity(invalid).await,
            Err(haruspex::peer::bootstrap::BootstrapError::InvalidProfile { error, .. }) if error == "accent_invalid"
        ));
        let mut profile = CreateIdentityInput::new("nancy");
        profile.avatar = Some(AVATAR.into());
        profile.accent = Some(7);
        bootstrap.create_identity(profile).await.unwrap();
        let BootstrapState::Ready { peer } = bootstrap.state() else {
            panic!("expected a ready peer");
        };
        peer.shutdown().await.unwrap();
        drop(bootstrap);

        let reopened = open_bootstrap(BootstrapOptions::new(root.path()))
            .await
            .unwrap();
        reopened.open().await.unwrap();
        let BootstrapState::Ready { peer } = reopened.state() else {
            panic!("expected the stored identity to reopen");
        };
        let card = peer.profile_get().await.unwrap().card;
        assert_eq!(card.accent, Some(7));
        assert!(card.avatar.is_some());
    }

    #[cfg(feature = "iroh")]
    mod seeded {
        use super::*;
        use haruspex::{
            identity::PeerKey,
            open_bootstrap,
            peer::bootstrap::{BootstrapError, BootstrapOptions},
            testing::world::cast_seed,
        };
        use std::collections::BTreeMap;

        fn vectors() -> BTreeMap<String, String> {
            serde_json::from_str(include_str!("../fixtures/world/keys.json")).unwrap()
        }

        fn options(name: &str) -> BootstrapOptions {
            let mut options = BootstrapOptions::new("unused-seed-data");
            options.memory = true;
            options.seed = Some(cast_seed(name).unwrap());
            options
        }

        #[tokio::test]
        async fn all_cast_members_seed_with_the_frozen_typescript_keys() {
            let world: Value =
                serde_json::from_str(include_str!("../fixtures/world/world.json")).unwrap();
            for (name, expected) in vectors() {
                let bootstrap = open_bootstrap(options(&name)).await.unwrap();
                let BootstrapState::Ready { peer } = bootstrap.state() else {
                    panic!("{name} did not reach ready");
                };
                let snapshot = peer.snapshot().await.unwrap();
                assert_eq!(
                    snapshot.device_key.canonical_text().unwrap(),
                    expected,
                    "{name}"
                );
                assert_eq!(
                    snapshot.profile.card.name,
                    world["people"][&name]["name"].as_str().unwrap()
                );
                assert_eq!(
                    snapshot.profile.card.bio.as_deref(),
                    world["people"][&name]["bio"].as_str()
                );
                assert_eq!(
                    snapshot.profile.card.accent,
                    world["people"][&name]["accent"].as_i64()
                );
                let status = &world["people"][&name]["status"];
                assert_eq!(
                    serde_json::to_value(&snapshot.profile.status).unwrap(),
                    status.clone(),
                    "{name}"
                );
                assert_eq!(
                    serde_json::to_value(snapshot.reachability).unwrap(),
                    world["settings"][&name]["reachability"]
                );
                assert_eq!(
                    serde_json::to_value(snapshot.audience).unwrap(),
                    world["settings"][&name]["presenceAudience"]
                );
                let owned: Vec<_> = snapshot
                    .groups
                    .owned
                    .iter()
                    .map(|entry| entry.body["card"]["name"].as_str().unwrap())
                    .collect();
                let member_of: Vec<_> = snapshot
                    .groups
                    .member_of
                    .iter()
                    .map(|entry| entry.body["card"]["name"].as_str().unwrap())
                    .collect();
                let invites: Vec<_> = snapshot
                    .groups
                    .invites
                    .iter()
                    .map(|entry| entry.body["card"]["name"].as_str().unwrap())
                    .collect();
                let expected = match name.as_str() {
                    "nancy" => (vec!["record club"], vec![], vec!["neighbors"]),
                    "sluggo" => (vec![], vec!["record club"], vec![]),
                    "rollo" => (vec!["neighbors"], vec![], vec![]),
                    _ => (vec![], vec![], vec![]),
                };
                assert_eq!((owned, member_of, invites), expected, "{name}");
            }
        }

        #[tokio::test]
        async fn seeded_nancy_has_both_friend_edges_tags_and_fritzis_pending_request() {
            let bootstrap = open_bootstrap(options("nancy")).await.unwrap();
            let BootstrapState::Ready { peer } = bootstrap.state() else {
                panic!("nancy did not reach ready");
            };
            let snapshot = peer.snapshot().await.unwrap();
            let keys = vectors();
            let friend_keys = ["sluggo", "rollo"]
                .into_iter()
                .map(|name| PeerKey::parse(&keys[name]).unwrap())
                .collect::<Vec<_>>();
            let friends = snapshot
                .social
                .edges
                .iter()
                .filter(|edge| edge.deleted_at.is_none())
                .collect::<Vec<_>>();
            assert_eq!(friends.len(), 2);
            for key in friend_keys {
                assert!(friends
                    .iter()
                    .any(|edge| edge.peer_key.as_ref() == Some(&key)));
            }
            let sluggo = PeerKey::parse(&keys["sluggo"]).unwrap();
            assert_eq!(
                friends
                    .iter()
                    .find(|edge| edge.peer_key.as_ref() == Some(&sluggo))
                    .unwrap()
                    .tags,
                ["neighbors".to_owned(), "record club".to_owned()]
            );
            let rollo = PeerKey::parse(&keys["rollo"]).unwrap();
            assert!(friends
                .iter()
                .find(|edge| edge.peer_key.as_ref() == Some(&rollo))
                .unwrap()
                .tags
                .is_empty());
            let fritzi = PeerKey::parse(&keys["fritzi"]).unwrap();
            assert!(snapshot.social.pending_requests.iter().any(|request| {
                request.body.from.key == fritzi
                    && request.body.status == haruspex::social::FriendRequestStatus::Pending
            }));

            let fritzi_bootstrap = open_bootstrap(options("fritzi")).await.unwrap();
            let BootstrapState::Ready { peer: fritzi_peer } = fritzi_bootstrap.state() else {
                panic!("fritzi did not reach ready");
            };
            assert!(fritzi_peer
                .snapshot()
                .await
                .unwrap()
                .social
                .outbound_requests
                .iter()
                .any(|request| {
                    request.body.to.key == PeerKey::parse(&keys["nancy"]).unwrap()
                        && request.body.status == haruspex::social::FriendRequestStatus::Pending
                }));
        }

        #[tokio::test]
        async fn cast_seed_refuses_persistent_storage_and_unknown_names_are_typed() {
            let mut persistent = BootstrapOptions::new("unused-seed-data");
            persistent.seed = Some(cast_seed("nancy").unwrap());
            assert!(matches!(
                open_bootstrap(persistent).await,
                Err(BootstrapError::SeedRequiresMemory)
            ));

            assert!(matches!(
                cast_seed("unknown"),
                Err(BootstrapError::UnknownCastName { available, .. })
                    if available == vectors().into_keys().collect::<Vec<_>>().join(", ")
            ));
        }
    }

    #[tokio::test]
    async fn remote_first_run_answers_and_host_limits_reach_the_peer() {
        use haruspex::social::{SocialLimitName, SocialLimits};
        let mut options = BootstrapOptions::new("unused-memory-data");
        options.memory = true;
        options.limits = SocialLimits::resolve([(SocialLimitName::Groups, 8.0)]);
        let bridge = PeerBridge::from_bootstrap(open_bootstrap(options).await.unwrap());
        // the params ts/src/peer/bootstrap/remote.ts sends for the first-run answers.
        let settings = json!({ "presenceAudience": "everyone", "requests": "not_allowed", "reachability": "open" });
        let created = bridge
            .handle(json!({ "method": "bootstrap_create_identity", "params": { "name": "nancy", "settings": settings } }))
            .await;
        assert_eq!(created, json!({ "ok": true, "value": null }));
        let snapshot = bridge
            .handle(json!({ "method": "snapshot", "params": {} }))
            .await;
        assert_eq!(snapshot["value"]["settings"]["requests"], "not_allowed");
        assert_eq!(snapshot["value"]["settings"]["presence"], "everyone");
        assert_eq!(snapshot["value"]["settings"]["reachability"], "open");
        assert_eq!(snapshot["value"]["limits"]["groups"], 8);
    }

    #[tokio::test]
    async fn memory_mode_creates_no_files_even_with_path_overrides() {
        let root = tempfile::tempdir().unwrap();
        let mut options = BootstrapOptions::new(root.path().join("data"));
        options.memory = true;
        options.paths.key = Some(root.path().join("keys").join("key"));
        options.paths.social = Some(root.path().join("social").join("store.db"));
        options.paths.devices = Some(root.path().join("devices").join("store.db"));
        options.paths.avatars = Some(root.path().join("avatars").join("store.db"));
        let bootstrap = open_bootstrap(options).await.unwrap();
        assert!(matches!(bootstrap.state(), BootstrapState::Empty));
        assert!(fs::read_dir(root.path()).unwrap().next().is_none());
        let mut profile = CreateIdentityInput::new("nancy");
        profile.avatar = Some(AVATAR.into());
        bootstrap.create_identity(profile).await.unwrap();
        assert!(matches!(bootstrap.state(), BootstrapState::Ready { .. }));
        assert!(fs::read_dir(root.path()).unwrap().next().is_none());
    }
}
