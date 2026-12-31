#![cfg(all(feature = "test-utils", feature = "backup"))]

use std::{fs, path::Path};

use haruspex::{
    backup::{open_file, parse_recovery_string, BackupScope},
    testing::peer::{
        build_peer_world, cast_key, parse_scenario, CastName, CoreScenarioPeer, ScenarioEnv,
        ScenarioStepper,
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
