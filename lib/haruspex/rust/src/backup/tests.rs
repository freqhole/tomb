use serde_json::{json, Value};

use super::*;
use crate::identity::signing::{base64url_decode, base64url_encode};

fn error_json(error: &BackupError) -> Value {
    match error {
        BackupError::BundleInvalid(reason) => {
            json!({ "code": error.code(), "reason": reason.code() })
        }
        _ => json!({ "code": error.code() }),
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
fn backup_write_key_signs_the_shared_proofs() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../fixtures/relay/backup/proofs.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let text = |field: &str| case[field].as_str().unwrap();
        let key = WriteKey::from_seed(hex32(&case["seed"]));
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
            key.put_proof(&relay, &aad, &payload, seq, bind).unwrap()
        } else {
            key.retract_proof(&relay, text("target"), seq).unwrap()
        };
        assert_eq!(proof.sig.value, text("sig"), "{}", case["name"]);
        assert_eq!(proof.seq, seq);
        let bound = case["bind"].as_bool() == Some(true);
        assert_eq!(proof.write_pub.as_deref(), bound.then(|| text("writePub")));
    }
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
