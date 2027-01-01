#![cfg(all(feature = "test-utils", feature = "backup"))]

use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use haruspex::{
    backup::{open_file, parse_recovery_string, BackupScope},
    devices::{derive_device_set, DeviceLimits, DeviceOpStore, DeviceStatus, MemoryDeviceOpStore},
    identity::{Ed25519Signer, PeerKey},
    peer::{
        bootstrap::{
            Bootstrap, BootstrapError, BootstrapLink, BootstrapMaterial, BootstrapOrigin,
            BootstrapPorts, BootstrapRuntime, BootstrapState, BootstrapStore, MemoryBootstrapStore,
            RestoreChoices,
        },
        PeerBridge, PeerCore, PeerDeviceOptions, PeerOptions, RestoreRefusal, Transport,
    },
    protocol::{BrowseCapability, Capabilities, CoreMessage},
    social::{MemorySocialStore, SenderProfile},
    testing::peer::{
        build_peer_world, cast_key, parse_scenario, CastName, CoreScenarioPeer, LoopbackNetwork,
        ManualClock, ScenarioEnv, ScenarioPeer, ScenarioStepper, SeqIds,
    },
};
use serde_json::{json, Value};

async fn world_after(scenario: &str) -> ScenarioEnv<CoreScenarioPeer> {
    let scenario = parse_scenario(scenario).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(step.ok, "step {}: {:?}", step.index, step.message);
    }
    world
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
            "name":"backup-copy",
            "cast":["nancy","nancy.phone","rollo"],
            "peers":{
                "nancy":{"apps":{"garden":{"name":"garden","relay":"rollo"}}},
                "nancy.phone":{"identity":"nancy","device":"phone"},
                "rollo":{"resourcePolicies":{"garden":{"v":1,"knock":"friends","memberInvites":false}}}
            },
            "steps":steps
        })
        .to_string(),
    )
    .await
}

struct LookupRuntime {
    network: LoopbackNetwork,
    keys: Mutex<Vec<PeerKey>>,
}

struct RestoreRuntime {
    network: LoopbackNetwork,
    clock: Arc<ManualClock>,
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
        let store = Arc::new(MemorySocialStore::new(material.identity.clone()).unwrap());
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
        PeerCore::open(options).map_err(|error| BootstrapError::failed(error.to_string()))
    }
}

#[async_trait]
impl BootstrapRuntime for LookupRuntime {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError> {
        Ok([self.keys.lock().unwrap().len() as u8 + 1; 32])
    }

    async fn start(
        &self,
        _: &BootstrapMaterial,
        _: Option<Arc<dyn Transport>>,
    ) -> Result<PeerCore, BootstrapError> {
        panic!("lookup must not start a persistent peer")
    }
}

#[async_trait]
impl BootstrapLink for LookupRuntime {
    async fn prepare(&self, seed: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError> {
        let key = Ed25519Signer::from_seed(seed).key().clone();
        self.keys.lock().unwrap().push(key.clone());
        Ok(Arc::new(self.network.transport_for(key)))
    }
}

#[tokio::test]
async fn first_run_lookup_uses_fresh_unstored_keys() {
    let world = joined_world(&[]).await;
    let changed = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        world
            .peer(CastName::Nancy)
            .unwrap()
            .bridge(json!({"method":"backup_set_copy","params":{"app":"garden","on":true}})),
    )
    .await
    .expect("copy setup stalled")
    .unwrap();
    let code = changed["value"]["recoveryCode"].as_str().unwrap();
    let runtime = Arc::new(LookupRuntime {
        network: world.network.clone(),
        keys: Mutex::default(),
    });
    let store = Arc::new(MemoryBootstrapStore::default());
    let mut ports = BootstrapPorts::new(
        store.clone(),
        runtime.clone(),
        Arc::new(world.clock.clone()),
    );
    ports.link = Some(runtime.clone());
    let bootstrap = Bootstrap::new(ports);
    bootstrap.open().await.unwrap();
    let bridge = PeerBridge::from_bootstrap(bootstrap.clone());
    let mut found_file = Vec::new();
    for _ in 0..2 {
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            bridge.handle(json!({"method":"bootstrap_find_backup_copy","params":{"code":code}})),
        )
        .await
        .expect("lookup stalled");
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(open_with(&result["value"], code).0, BackupScope::Small);
        let preview = bridge
            .handle(json!({
                "method": "bootstrap_preview_restore",
                "params": {"file": result["value"]["file"], "code": code}
            }))
            .await;
        assert_eq!(preview["ok"], true, "{preview}");
        assert_eq!(
            preview["value"]["identity"],
            json!(cast_key(CastName::Nancy))
        );
        assert_eq!(preview["value"]["scope"], "small");
        assert_eq!(preview["value"]["used"], false);
        assert_eq!(preview["value"]["friends"], 1);
        assert_eq!(preview["value"]["apps"], 1);
        found_file = base64url_decode(result["value"]["file"].as_str().unwrap()).unwrap();
    }
    let invalid = bridge
        .handle(json!({"method":"bootstrap_find_backup_copy","params":{"code":"invalid"}}))
        .await;
    assert_eq!(invalid["error"]["code"], "recovery_code_invalid");
    let keys = runtime.keys.lock().unwrap();
    assert_eq!(keys.len(), 2);
    assert_ne!(keys[0], keys[1]);
    for key in keys.iter() {
        assert_eq!(world.network.dial_count(key, &cast_key(CastName::Rollo)), 1);
        assert_eq!(world.network.dial_count(key, &cast_key(CastName::Nancy)), 0);
    }
    drop(keys);
    assert!(matches!(bootstrap.state(), BootstrapState::Empty));
    assert!(store.find().await.unwrap().is_none());

    let restored_store = Arc::new(MemoryBootstrapStore::default());
    let clock = Arc::new(world.clock.clone());
    let runtime = Arc::new(RestoreRuntime {
        network: world.network.clone(),
        clock: clock.clone(),
    });
    let restored = Bootstrap::new(BootstrapPorts::new(restored_store.clone(), runtime, clock));
    restored.open().await.unwrap();
    assert_eq!(
        restored
            .preview_restore(&found_file, code)
            .await
            .unwrap()
            .identity,
        *cast_key(CastName::Nancy)
    );
    assert_eq!(
        restored
            .restore_file(&found_file, code, RestoreChoices::default())
            .await
            .unwrap()
            .scope,
        BackupScope::Small
    );
    assert_eq!(
        restored_store.find().await.unwrap().unwrap().identity,
        *cast_key(CastName::Nancy)
    );
    let stranger = Ed25519Signer::from_seed(&[83; 32]);
    let transport = world.network.transport_for(stranger.key().clone());
    let stream = transport.dial(&cast_key(CastName::Rollo)).await.unwrap();
    let hello = CoreMessage::Hello {
        v: 1,
        node_id: stranger.key().canonical_text().unwrap(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Public)
            .with_feature("relay-items", 2)
            .with_feature("relay-app-info", 1),
    };
    stream
        .send(serde_json::to_vec(&hello).unwrap())
        .await
        .unwrap();
    assert!(stream.next_frame().await.unwrap().is_some());
    stream
        .send(serde_json::to_vec(&json!({"type":"haruspex:relay-list","v":2})).unwrap())
        .await
        .unwrap();
    let listing = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while let Some(frame) = stream.next_frame().await.unwrap() {
            let value: Value = serde_json::from_slice(&frame).unwrap();
            if value["type"] == "haruspex:relay-listing" {
                return Some(value);
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    if let Some(listing) = listing {
        assert_eq!(listing["entries"], json!([]));
    }
    stream.close();
}

fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    data_encoding::BASE64URL_NOPAD.decode(text.as_bytes()).ok()
}

async fn export(peer: &CoreScenarioPeer, scope: &str) -> Value {
    peer.bridge(json!({"method": "backup_export_file", "params": {"scope": scope}}))
        .await
        .unwrap()
}

fn open_with(value: &Value, text: &str) -> (BackupScope, Value) {
    let bytes = base64url_decode(value["file"].as_str().unwrap()).unwrap();
    let (code, _hubs) = parse_recovery_string(text).unwrap();
    open_file(&bytes, &code).unwrap()
}

fn open(value: &Value) -> (BackupScope, Value) {
    open_with(value, value["recoveryCode"].as_str().unwrap())
}

#[tokio::test]
async fn backup_scenario_codes_are_isolated_between_worlds() {
    let first = joined_world(&[]).await;
    let second = joined_world(&[]).await;
    first
        .peer(CastName::Nancy)
        .unwrap()
        .run(
            "setBackupCopy",
            json!({"app":"garden","on":true}).as_object().unwrap(),
        )
        .await
        .unwrap();
    let error = second
        .peer(CastName::Nancy)
        .unwrap()
        .run(
            "findBackupCopy",
            json!({"codeFrom":"nancy"}).as_object().unwrap(),
        )
        .await
        .unwrap_err();
    assert_eq!(error, "no recovery code shown for that peer");
}

#[tokio::test]
async fn full_file_restores_on_a_fresh_device_without_removing_the_old_one() {
    let world = world_after(
        r#"{"name":"restore-file","cast":["nancy","sluggo"],
            "peers":{"nancy":{"knows":["sluggo"]}},
            "steps":[
                {"peer":"nancy","do":"seedChat","args":{"thread":"history","with":["sluggo"],
                 "messages":[{"from":"nancy","at":1,"text":"hello"}]}}
            ]}"#,
    )
    .await;
    let exported = export(world.peer(CastName::Nancy).unwrap(), "full").await;
    let file = base64url_decode(exported["value"]["file"].as_str().unwrap()).unwrap();
    let code = exported["value"]["recoveryCode"].as_str().unwrap();
    let clock = Arc::new(world.clock.clone());
    let store = Arc::new(MemoryBootstrapStore::default());
    let runtime = Arc::new(RestoreRuntime {
        network: world.network.clone(),
        clock: clock.clone(),
    });
    let bootstrap = Bootstrap::new(BootstrapPorts::new(store.clone(), runtime, clock));
    bootstrap.open().await.unwrap();

    assert!(matches!(
        bootstrap.preview_restore(&file, "invalid").await,
        Err(BootstrapError::RestoreRefused {
            refusal: RestoreRefusal::CodeInvalid,
            ..
        })
    ));
    assert!(matches!(bootstrap.state(), BootstrapState::Empty));
    assert!(store.find().await.unwrap().is_none());
    let preview = bootstrap.preview_restore(&file, code).await.unwrap();
    assert_eq!(preview.identity, *cast_key(CastName::Nancy));
    assert_eq!((preview.threads, preview.messages), (1, 1));
    let imported = bootstrap
        .restore_file(&file, code, RestoreChoices::default())
        .await
        .unwrap();
    assert_eq!((imported.threads, imported.messages), (1, 1));
    let material = store.find().await.unwrap().unwrap();
    let fresh = Ed25519Signer::from_seed(&material.key).key().clone();
    assert_ne!(&fresh, cast_key(CastName::Nancy));
    let set = derive_device_set(&material.identity, &material.ops).unwrap();
    for key in [cast_key(CastName::Nancy), &fresh] {
        assert!(set
            .devices
            .iter()
            .any(|entry| &entry.key == key && entry.status == DeviceStatus::Active));
    }
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        panic!("expected restored peer");
    };
    let repeated = peer.backup().import_file(&file, code).await.unwrap();
    assert_eq!((repeated.threads, repeated.messages), (0, 0));
    assert_eq!(
        repeated.skipped,
        [open(&exported["value"]).1["chat"][0]["thread"]["threadId"]
            .as_str()
            .unwrap()]
    );
    assert_eq!(
        bootstrap
            .restore_file(&file, code, RestoreChoices::default())
            .await
            .unwrap_err(),
        BootstrapError::IdentityExists
    );
}

#[tokio::test]
async fn app_copies_refresh_automatically_on_change_and_weekly() {
    let world = joined_world(&[
        json!({"peer":"nancy","do":"setBackupCopy","args":{"app":"garden","on":true}}),
        json!({"settle":true}),
        json!({"peer":"nancy","do":"setProfile","args":{"patch":{"name":"nancy updated"}}}),
        json!({"settle":true}),
    ])
    .await;
    let nancy = world.peer(CastName::Nancy).unwrap();
    let copies = || async {
        nancy
            .bridge(json!({"method":"backup_copies","params":{}}))
            .await
            .unwrap()["value"]["copies"][0]["savedAt"]
            .as_i64()
            .unwrap()
    };
    let first = copies().await;
    world.clock.advance(60 * 60 * 1000).unwrap();
    world.settle().await.unwrap();
    let changed = copies().await;
    assert_eq!(changed, first + 60 * 60 * 1000);
    world.clock.advance(60 * 60 * 1000).unwrap();
    world.settle().await.unwrap();
    assert_eq!(copies().await, changed);
    world
        .clock
        .advance(7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000)
        .unwrap();
    world.settle().await.unwrap();
    assert_eq!(copies().await, changed + 7 * 24 * 60 * 60 * 1000);
}

#[tokio::test]
async fn full_export_opens_with_its_code_and_holds_one_snapshot() {
    let world = world_after(
        r#"{"name":"export-full","cast":["nancy","sluggo","rollo"],
            "peers":{"nancy":{"knows":["sluggo"]}},
            "steps":[
                {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
                {"settle":true},
                {"peer":"sluggo","do":"acceptRequest","args":{"from":"nancy"}},
                {"settle":true},
                {"peer":"nancy","do":"seedChat","args":{"thread":"trio","with":["sluggo","rollo"],
                 "messages":[{"from":"sluggo","at":2,"text":"second"},
                             {"from":"nancy","at":1,"text":"hello there"}]}},
                {"peer":"nancy","do":"createGroup","args":{"name":"garden club"}},
                {"settle":true}
            ]}"#,
    )
    .await;
    let nancy = world.peer(CastName::Nancy).unwrap();
    let full = export(nancy, "full").await;
    assert_eq!(full["ok"], true, "{full}");
    let value = &full["value"];
    let (scope, payload) = open(value);
    assert_eq!(scope, BackupScope::Full);
    assert_eq!(payload["identity"], json!(cast_key(CastName::Nancy)));
    // genesis plus the backup key the first export armed, sorted by op id.
    let ops = payload["device_ops"].as_array().unwrap();
    assert_eq!(ops.len(), 2);
    assert_eq!(
        ops.iter()
            .filter(|op| op.to_string().contains("add_backup_key"))
            .count(),
        1
    );
    assert_eq!(
        payload["friends"],
        json!([{"peer": cast_key(CastName::Sluggo), "status": "accepted"}])
    );
    let chat = payload["chat"].as_array().unwrap();
    assert_eq!(chat.len(), 1);
    let members = chat[0]["thread"]["members"].as_array().unwrap();
    assert!(members.contains(&json!(cast_key(CastName::Nancy))));
    let messages = chat[0]["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["text"], "hello there");
    assert_eq!(messages[1]["text"], "second");
    assert!(messages[0].get("status").is_none());
    let groups = payload["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["relationship"], "owned");
    assert_eq!(groups[0]["card"]["name"], "garden club");
    assert!(groups[0]["card"].get("avatar").is_none());
    assert_eq!(payload["apps"], json!([]));
    assert_eq!(
        value["summary"],
        json!({"deviceOps": 2, "friends": 1, "apps": 0, "groups": 1, "threads": 1,
               "messages": 2, "avatar": "none"})
    );
    assert_eq!(payload["profile"]["avatar"], Value::Null);

    let small = export(nancy, "small").await;
    // the second export seals under the stored code, so it shows no new one.
    assert_eq!(small["value"]["recoveryCode"], Value::Null, "{small}");
    let (scope, payload) = open_with(&small["value"], value["recoveryCode"].as_str().unwrap());
    assert_eq!(scope, BackupScope::Small);
    let mut fields: Vec<_> = payload.as_object().unwrap().keys().cloned().collect();
    fields.sort();
    assert_eq!(
        fields,
        [
            "apps",
            "backup_key",
            "created_at",
            "device_names",
            "device_ops",
            "friends",
            "identity",
            "profile",
            "relay_hubs",
            "settings"
        ]
    );
    let fresh = nancy
        .bridge(json!({"method": "backup_new_recovery_code", "params": {}}))
        .await
        .unwrap();
    let fresh = fresh["value"].as_str().unwrap_or_else(|| panic!("{fresh}"));
    assert_ne!(json!(fresh), value["recoveryCode"]);
    let newer = export(nancy, "small").await;
    assert_eq!(newer["value"]["recoveryCode"], Value::Null, "{newer}");
    assert_eq!(open_with(&newer["value"], fresh).0, BackupScope::Small);
    let (old, _) = parse_recovery_string(value["recoveryCode"].as_str().unwrap()).unwrap();
    let bytes = base64url_decode(newer["value"]["file"].as_str().unwrap()).unwrap();
    assert!(open_file(&bytes, &old).is_err());
}

#[tokio::test]
async fn export_refuses_on_an_unlinked_device_and_unknown_scopes() {
    let world = world_after(
        r#"{"name":"export-unlinked","cast":["nancy","nancy.phone"],
            "peers":{"nancy.phone":{"identity":"nancy","device":"phone","linked":false}},
            "steps":[
                {"peer":"nancy.phone","do":"exportBackup",
                 "args":{"refused":{"reason":"device_not_active"}}},
                {"peer":"nancy","do":"exportBackup","args":{"scope":"full"}}
            ]}"#,
    )
    .await;
    let phone = world.peer(CastName::NancyPhone).unwrap();
    let refused = export(phone, "small").await;
    assert_eq!(refused["error"]["code"], "device_not_active", "{refused}");
    let nancy = world.peer(CastName::Nancy).unwrap();
    let bad = export(nancy, "everything").await;
    assert_eq!(bad["ok"], false, "{bad}");
    assert!(!bad.to_string().contains("recoveryCode"));
}

#[tokio::test]
async fn shared_backup_scenarios() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios/backup");
    let mut paths: Vec<_> = fs::read_dir(fixtures)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    assert_eq!(paths.len(), 6);
    let mut failures = Vec::new();
    for path in paths {
        let scenario = parse_scenario(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.clone();
        assert_eq!(path.file_stem().unwrap().to_str(), Some(name.as_str()));
        let world = build_peer_world(&scenario)
            .await
            .unwrap_or_else(|error| panic!("{name}: setup: {error}"));
        let mut stepper = ScenarioStepper::new(&scenario, &world);
        let failure = loop {
            match stepper.next().await {
                Ok(Some(step)) if !step.ok => {
                    break Some(format!("step {}: {}", step.index, step.message.unwrap()));
                }
                Ok(Some(_)) => {}
                Ok(None) => break None,
                Err(error) => break Some(error.to_string()),
            }
        };
        println!("{name} | {}", failure.as_deref().unwrap_or("passing"));
        if let Some(failure) = failure {
            failures.push(format!("{name}: {failure}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
