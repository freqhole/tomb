use serde_json::{json, Value};

use super::*;
use crate::identity::signing::{base64url_decode, base64url_encode};

const BUNDLES: &str = include_str!("../../fixtures/backup/bundles.json");
const MUTATIONS: &str = include_str!("../../fixtures/backup/mutations.json");

fn unlock(spec: &Value) -> Result<Unlock, BackupError> {
    Ok(match spec["kind"].as_str().unwrap() {
        "recovery_code" => {
            Unlock::RecoveryCode(RecoveryCode::parse(spec["text"].as_str().unwrap())?)
        }
        "passkey" => Unlock::passkey(
            spec["credential_id"].as_str().unwrap(),
            spec["rp_id"].as_str().unwrap(),
            base64url_decode(spec["prf_output"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap(),
        ),
        kind => panic!("unknown unlock kind {kind}"),
    })
}

fn registry(case: &Value) -> DatasetRegistry {
    let mut registry = DatasetRegistry::standard();
    for spec in case["register"].as_array().into_iter().flatten() {
        let leak =
            |key: &str| &*Box::leak(spec[key].as_str().unwrap().to_string().into_boxed_str());
        let spec = DatasetSpec::new(
            leak("dataset"),
            leak("owner"),
            spec["max_bytes"].as_u64().unwrap() as usize,
            spec["light"].as_bool().unwrap(),
            |_| true,
        );
        registry.register(Box::leak(Box::new(spec))).unwrap();
    }
    registry
}

fn policy(case: &Value) -> SizePolicy {
    let mut policy = SizePolicy {
        light: case["light"].as_bool().unwrap_or(false),
        ..SizePolicy::default()
    };
    if let Some(cap) = case["max_bundle_bytes"].as_u64() {
        policy.max_bundle_bytes = cap as usize;
    }
    policy
}

fn datasets(value: &Value) -> Datasets {
    serde_json::from_value(value.clone()).unwrap()
}

/// draws in the order the fixture's `draw_order` states.
fn build_case(case: &Value) -> Result<(String, Vec<String>), BackupError> {
    let seed: [u8; 32] = hex::decode(case["seed"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let mut rng = BackupRng::seeded(seed);
    let generation = case["generation"].as_u64().unwrap();
    let key = DatasetKey::generate(&mut rng);
    let unlocks: Vec<_> = case["unlocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|spec| unlock(spec).unwrap())
        .collect();
    let slots: Vec<_> = unlocks
        .iter()
        .map(|unlock| add_slot(unlock, generation, &key, &mut rng))
        .collect();
    let datasets = datasets(&case["datasets"]);
    let input = BuildInput {
        identity_id: case["identity_id"].as_str().unwrap().parse().unwrap(),
        created_at: case["created_at"].as_u64().unwrap(),
        generation,
        key: &key,
        slots: &slots,
        datasets: &datasets,
    };
    let bytes = build(&input, &registry(case), &policy(case), &mut rng)?;
    Ok((
        String::from_utf8(bytes).unwrap(),
        unlocks.iter().map(Unlock::locator).collect(),
    ))
}

fn error_json(error: &BackupError) -> Value {
    match error {
        BackupError::BundleInvalid(reason) => {
            json!({ "code": error.code(), "reason": reason.code() })
        }
        BackupError::TooLarge { dataset, .. } => {
            json!({ "code": error.code(), "dataset": dataset })
        }
        _ => json!({ "code": error.code() }),
    }
}

#[test]
fn backup_bundles_match_fixtures() {
    let fixture: Value = serde_json::from_str(BUNDLES).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (bundle, locators) = build_case(case).unwrap();
        let expected = &case["expected"];
        assert_eq!(
            json!({ "bundle": bundle, "locators": locators }),
            json!({ "bundle": expected["bundle"], "locators": expected["locators"] }),
            "{name}: build output"
        );
        for spec in case["unlocks"].as_array().unwrap() {
            let opened = import(
                bundle.as_bytes(),
                &unlock(spec).unwrap(),
                &registry(case),
                &SizePolicy::default(),
            )
            .unwrap();
            assert_eq!(
                opened.datasets,
                datasets(expected.get("datasets").unwrap_or(&case["datasets"])),
                "{name}: datasets"
            );
            assert_eq!(opened.created_at, case["created_at"].as_u64().unwrap());
        }
    }
}

fn mutate(bundle: &str, steps: &Value) -> String {
    let mut value: Value = serde_json::from_str(bundle).unwrap();
    for step in steps.as_array().into_iter().flatten() {
        let target = value
            .pointer_mut(step["pointer"].as_str().unwrap())
            .unwrap();
        match step["op"].as_str().unwrap() {
            "flip_byte" => {
                let mut bytes = base64url_decode(target.as_str().unwrap()).unwrap();
                bytes[step["index"].as_u64().unwrap() as usize] ^= 1;
                *target = json!(base64url_encode(&bytes));
            }
            "replace" => *target = step["value"].clone(),
            op => panic!("unknown mutation {op}"),
        }
    }
    crate::record::canonical_json(&value).unwrap()
}

#[test]
fn backup_mutations_fail_with_typed_reasons() {
    let bundles: Value = serde_json::from_str(BUNDLES).unwrap();
    let fixture: Value = serde_json::from_str(MUTATIONS).unwrap();
    for case in fixture["import"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let base = bundles["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == case["base"])
            .unwrap();
        let bundle = mutate(
            base["expected"]["bundle"].as_str().unwrap(),
            &case["mutation"],
        );
        let error = unlock(&case["unlock"])
            .and_then(|unlock| {
                import(bundle.as_bytes(), &unlock, &registry(base), &policy(case)).map(|_| ())
            })
            .unwrap_err();
        assert_eq!(error_json(&error), case["expected"], "{name}");
    }
    for case in fixture["build"].as_array().unwrap() {
        let error = build_case(case).unwrap_err();
        assert_eq!(error_json(&error), case["expected"], "{}", case["name"]);
    }
}

#[test]
fn backup_recovery_code_text_round_trips_and_normalises() {
    let mut rng = BackupRng::seeded([7; 32]);
    let code = RecoveryCode::generate(&mut rng);
    let text = code.text();
    assert_eq!(text.len(), 14 * 4 + 13);
    assert_eq!(RecoveryCode::parse(&text).unwrap(), code);
    let loose = text
        .replace('-', " ")
        .replace('0', "o")
        .replace('1', "l")
        .to_lowercase();
    assert_eq!(RecoveryCode::parse(&loose).unwrap(), code);
    let mut typo = text.into_bytes();
    typo[0] = if typo[0] == b'A' { b'B' } else { b'A' };
    assert_eq!(
        RecoveryCode::parse(std::str::from_utf8(&typo).unwrap()),
        Err(BackupError::RecoveryCodeInvalid)
    );
}

#[test]
fn backup_control_record_merges_and_derives_the_write_key() {
    let mut rng = BackupRng::seeded([9; 32]);
    let target = |slot: u128| BackupTarget {
        slot_id: uuid::Uuid::from_u128(slot),
        credential_id: None,
        kind: TargetKind::RecoveryCode,
        locator: "locator:00".into(),
        hubs: Vec::new(),
        hub_slot_state: None,
    };
    let mut older = ControlRecord::new(&mut rng);
    older.targets = vec![target(1), target(2)];
    let mut newer = older.clone();
    newer.last_seq = 3;
    newer.targets = vec![target(2), target(3)];
    let merged = older.clone().merge(newer.clone());
    assert_eq!(merged.last_seq, 3);
    let slots: Vec<_> = merged.targets.iter().map(|t| t.slot_id.as_u128()).collect();
    assert_eq!(slots, vec![2, 3, 1]);
    assert_eq!(merged.write_pub(), older.write_pub());
    assert!(control::valid(&serde_json::to_value(&merged).unwrap()));
}

#[test]
fn backup_control_record_signs_the_shared_write_key_proofs() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../fixtures/relay/backup/proofs.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let text = |field: &str| case[field].as_str().unwrap();
        let mut record = ControlRecord::new(&mut BackupRng::seeded([9; 32]));
        hex::decode_to_slice(text("seed"), &mut record.write_seed).unwrap();
        let relay = crate::identity::PeerKey::parse(text("relay")).unwrap();
        let seq = case["seq"].as_u64().unwrap();
        let proof = if text("op") == "put" {
            let aad = crate::relay::relay_header_aad(
                text("suite"),
                text("kind"),
                text("target"),
                Some(text("slot")),
            );
            let payload = base64url_decode(text("payload")).unwrap();
            let bind = case["bind"].as_bool().unwrap();
            record.put_proof(&relay, &aad, &payload, seq, bind).unwrap()
        } else {
            record.retract_proof(&relay, text("target"), seq).unwrap()
        };
        assert_eq!(proof.sig.value, text("sig"), "{}", case["name"]);
        assert_eq!(proof.seq, seq);
        let bound = case["bind"].as_bool() == Some(true);
        assert_eq!(proof.write_pub.as_deref(), bound.then(|| text("writePub")));
    }
}

#[test]
fn backup_registry_refuses_bad_app_datasets() {
    static BAD: DatasetSpec = DatasetSpec::new("music:playlists", "video", 10, false, |_| true);
    static GOOD: DatasetSpec = DatasetSpec::new("music:playlists", "music", 10, false, |_| true);
    let mut registry = DatasetRegistry::standard();
    assert_eq!(
        registry.register(&BAD),
        Err(DatasetRegistryError::InvalidName("music:playlists"))
    );
    assert_eq!(registry.register(&GOOD), Ok(()));
    assert_eq!(
        registry.register(&GOOD),
        Err(DatasetRegistryError::Duplicate("music:playlists"))
    );
}

const FILES: &str = include_str!("../../fixtures/backup/files.json");

fn files() -> Value {
    serde_json::from_str(FILES).unwrap()
}

fn hex32(value: &Value) -> [u8; 32] {
    hex::decode(value.as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap()
}

fn keys(value: &Value) -> Vec<crate::identity::PeerKey> {
    serde_json::from_value(value.clone()).unwrap()
}

#[test]
fn backup_file_arm_matches_fixture() {
    let fixture = files();
    let arm = &fixture["arm"];
    let identity = serde_json::from_value(arm["identity"].clone()).unwrap();
    let armed = arm_backup_key(
        &identity,
        &keys(&arm["hubs"]),
        &mut BackupRng::seeded(hex32(&arm["seed"])),
    )
    .unwrap();
    let maintenance = &armed.maintenance;
    assert_eq!(
        json!({
            "code": armed.code.text(),
            "recovery_string": recovery_string(&armed.code, &maintenance.hubs).unwrap(),
            "seed": hex::encode(armed.seed),
            "backup_key": maintenance.backup_key,
            "wrap_key": hex::encode(maintenance.wrap_key),
            "backup_key_wrap_key": hex::encode(armed.code.backup_key_wrap_key()),
            "locator": maintenance.locator,
            "hubs": maintenance.hubs,
        }),
        arm["expected"]
    );
    let seed = unwrap_backup_seed(&armed.code, &identity, &maintenance.backup_key).unwrap();
    assert_eq!(hex::encode(seed), arm["expected"]["seed"]);
}

#[test]
fn backup_file_seal_matches_fixture() {
    let fixture = files();
    let code = RecoveryCode::parse(fixture["arm"]["expected"]["code"].as_str().unwrap()).unwrap();
    let wrap_key = hex32(&fixture["arm"]["expected"]["wrap_key"]);
    assert_eq!(code.wrap_key(), wrap_key);
    for case in fixture["seal"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let scope: BackupScope = serde_json::from_value(case["scope"].clone()).unwrap();
        let sealed = seal_file(
            &case["plaintext"],
            scope,
            &wrap_key,
            &mut BackupRng::seeded(hex32(&case["seed"])),
        )
        .unwrap();
        let expected = case["expected"]["file"].as_str().unwrap();
        assert_eq!(String::from_utf8(sealed).unwrap(), expected, "{name}");
        assert_eq!(
            open_file(expected.as_bytes(), &code).unwrap(),
            (scope, case["plaintext"].clone()),
            "{name}"
        );
    }
}

fn mutate_file(file: &str, steps: &Value) -> Vec<u8> {
    let steps = steps.as_array().unwrap();
    if let [step] = steps.as_slice() {
        if step["op"] == "append_text" {
            return format!("{file}{}", step["text"].as_str().unwrap()).into_bytes();
        }
    }
    let mut value: Value = serde_json::from_str(file).unwrap();
    for step in steps {
        let pointer = step["pointer"].as_str().unwrap();
        let (parent, last) = pointer.rsplit_once('/').unwrap();
        let parent = value.pointer_mut(parent).unwrap().as_object_mut().unwrap();
        match step["op"].as_str().unwrap() {
            "flip_byte" => {
                let mut bytes = base64url_decode(parent[last].as_str().unwrap()).unwrap();
                bytes[step["index"].as_u64().unwrap() as usize] ^= 1;
                parent.insert(last.to_owned(), json!(base64url_encode(&bytes)));
            }
            "replace" => {
                parent.insert(last.to_owned(), step["value"].clone());
            }
            op => panic!("unknown mutation {op}"),
        }
    }
    crate::record::canonical_json(&value).unwrap().into_bytes()
}

#[test]
fn backup_file_open_mutations_fail_with_typed_reasons() {
    let fixture = files();
    let code_text = fixture["arm"]["expected"]["code"].as_str().unwrap();
    let small = fixture["seal"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "small")
        .unwrap()["expected"]["file"]
        .as_str()
        .unwrap();
    for case in fixture["open"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let code = RecoveryCode::parse(case["code"].as_str().unwrap_or(code_text)).unwrap();
        let error = open_file(&mutate_file(small, &case["mutation"]), &code).unwrap_err();
        assert_eq!(error_json(&error), case["expected"], "{name}");
    }
}

#[test]
fn backup_recovery_strings_parse_as_fixture() {
    let fixture = files();
    for case in fixture["recovery_strings"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let got = match parse_recovery_string(case["input"].as_str().unwrap()) {
            Ok((code, hubs)) => json!({ "code": code.text(), "hubs": hubs }),
            Err(error) => error_json(&error),
        };
        assert_eq!(got, case["expected"], "{name}");
    }
}
