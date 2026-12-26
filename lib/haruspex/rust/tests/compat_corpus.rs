use std::{fs, path::PathBuf};

use haruspex::{
    friend::FriendEdge,
    protocol::{drop_unsupported_digest_entries, FriendzMessage, UnsupportedReason},
};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn normalize_empty_arrays(value: Value) -> Value {
    let Value::Object(mut object) = value else {
        return value;
    };
    let fields: &[&str] = match object.get("type").and_then(Value::as_str) {
        Some("blob-seek") => &["needed"],
        Some("blob-offer") => &["available"],
        Some("knock-outcome") => &["grantedResourceIds"],
        Some("gossip-digest") => &[
            "pendingKnocks",
            "profiles",
            "pendingFriendRequests",
            "friendRequestOutcomes",
        ],
        _ => &[],
    };
    for field in fields {
        if object
            .get(*field)
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
        {
            object.remove(*field);
        }
    }
    Value::Object(object)
}

fn replay_snapshot(case: &Value) {
    let name = case["name"].as_str().expect("snapshot name");
    let source = case["source"].as_str().expect("snapshot source");
    let (tag, rest) = source.split_once('@').expect("snapshot source tag");
    let (commit, path) = rest.split_once(':').expect("snapshot source commit");
    assert!(
        !tag.is_empty()
            && tag
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            && commit.len() == 40
            && commit
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "{name}: invalid snapshot source"
    );
    let filename = path
        .strip_prefix("lib/haruspex/rust/fixtures/protocol/")
        .expect("snapshot fixture path");
    assert!(!filename.contains('/') && filename.ends_with(".json"));
    let encoded = case["sourceBytesBase64"].as_str().expect("snapshot bytes");
    let bytes = data_encoding::BASE64.decode(encoded.as_bytes()).unwrap();
    assert_eq!(data_encoding::BASE64.encode(&bytes), encoded, "{name}");
    let hash = hex::encode(Sha256::digest(&bytes));
    assert_eq!(
        hash,
        case["sourceSha256"].as_str().expect("snapshot hash"),
        "{name}: source hash"
    );
    let input: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(input, case["input"], "{name}: source input");
    let message: FriendzMessage = serde_json::from_value(input.clone()).unwrap();
    assert!(
        matches!(
            &message,
            FriendzMessage::Core(_) | FriendzMessage::AppExtension { .. }
        ),
        "{name}: snapshot is unsupported"
    );
    let output = serde_json::to_value(message).unwrap();
    assert_eq!(
        normalize_empty_arrays(output.clone()),
        normalize_empty_arrays(input),
        "{name}: snapshot rewrite"
    );
    let replay: FriendzMessage = serde_json::from_value(output.clone()).unwrap();
    assert_eq!(serde_json::to_value(replay).unwrap(), output, "{name}");
}

#[test]
fn snapshot_replay_checks_hash_and_preserves_wire_fields() {
    let bytes = br#"{"type":"profile-request","v":1}"#;
    let mut snapshot = serde_json::json!({
        "name": "test",
        "source": format!("v1@{}:lib/haruspex/rust/fixtures/protocol/example.json", "a".repeat(40)),
        "sourceSha256": hex::encode(Sha256::digest(bytes)),
        "sourceBytesBase64": data_encoding::BASE64.encode(bytes),
        "input": serde_json::from_slice::<Value>(bytes).unwrap(),
    });
    replay_snapshot(&snapshot);
    snapshot["sourceSha256"] = Value::String("0".repeat(64));
    assert!(std::panic::catch_unwind(|| replay_snapshot(&snapshot)).is_err());
    let lossy = br#"{"type":"profile-request","v":1,"lost":true}"#;
    snapshot["sourceSha256"] = Value::String(hex::encode(Sha256::digest(lossy)));
    snapshot["sourceBytesBase64"] = Value::String(data_encoding::BASE64.encode(lossy));
    snapshot["input"] = serde_json::from_slice(lossy).unwrap();
    assert!(std::panic::catch_unwind(|| replay_snapshot(&snapshot)).is_err());
    let empty_loss = br#"{"type":"profile-request","v":1,"lost":[]}"#;
    snapshot["sourceSha256"] = Value::String(hex::encode(Sha256::digest(empty_loss)));
    snapshot["sourceBytesBase64"] = Value::String(data_encoding::BASE64.encode(empty_loss));
    snapshot["input"] = serde_json::from_slice(empty_loss).unwrap();
    assert!(std::panic::catch_unwind(|| replay_snapshot(&snapshot)).is_err());
    assert_ne!(
        normalize_empty_arrays(serde_json::json!({"type":"heartbeat","appPayload":{"future":[]}})),
        normalize_empty_arrays(serde_json::json!({"type":"heartbeat","appPayload":{}}))
    );
}

#[test]
fn replay_compat_corpus() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/compat");
    let mut releases: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| entry.file_type().unwrap().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("release-"))
        .collect();
    releases.sort();
    assert!(releases.iter().any(|name| name == "release-v0.3.32"));
    let mut groups = vec!["current-snapshot".to_owned(), "future".to_owned()];
    groups.extend(releases);
    for group in groups {
        let mut files: Vec<_> = fs::read_dir(root.join(&group))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
            .collect();
        files.sort();
        assert!(!files.is_empty(), "{group}: no corpus files");
        for path in files {
            let cases: Vec<Value> = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert!(!cases.is_empty(), "{}: no cases", path.display());
            for case in cases {
                let name = case["name"].as_str().expect("case name");
                let input = case["input"].clone();
                match case["category"].as_str().expect("case category") {
                    "wire-snapshot" => replay_snapshot(&case),
                    "wire" => {
                        let expected = &case["expect"];
                        if expected["sameWire"] == true {
                            assert_eq!(
                                expected["rust"], expected["ts"],
                                "{name}: expected shared wire output"
                            );
                        }
                        let mut object = input.as_object().cloned().unwrap_or_default();
                        assert_eq!(
                            drop_unsupported_digest_entries(&mut object),
                            expected["droppedEntries"].as_u64().unwrap_or(0) as usize,
                            "{name}: dropped entries"
                        );
                        let parsed = serde_json::from_value::<FriendzMessage>(input);
                        match expected["kind"].as_str().expect("expected kind") {
                            "error" => assert!(parsed.is_err(), "{name}: accepted malformed wire"),
                            "unsupported" => {
                                let FriendzMessage::Unsupported(unsupported) = parsed.unwrap()
                                else {
                                    panic!("{name}: expected unsupported");
                                };
                                assert_eq!(
                                    unsupported.message_type, expected["messageType"],
                                    "{name}"
                                );
                                assert_eq!(
                                    unsupported.reason.as_str(),
                                    expected["reason"],
                                    "{name}"
                                );
                                match &unsupported.reason {
                                    UnsupportedReason::Version { v } => {
                                        assert_eq!(*v, expected["v"].as_u64().unwrap(), "{name}")
                                    }
                                    UnsupportedReason::AuthorizingValue { field } => {
                                        assert_eq!(
                                            field,
                                            expected["field"].as_str().unwrap(),
                                            "{name}"
                                        )
                                    }
                                    UnsupportedReason::UnknownType => {}
                                    _ => panic!("{name}: unrecognized unsupported reason"),
                                }
                                match expected["reply"].as_str().unwrap() {
                                    "none" => assert!(!unsupported.is_request(), "{name}"),
                                    "error" => {
                                        assert!(unsupported.is_request(), "{name}");
                                        assert_eq!(
                                            unsupported.reply_text(),
                                            expected["replyText"],
                                            "{name}"
                                        );
                                    }
                                    other => panic!("{name}: unexpected reply {other}"),
                                }
                            }
                            kind @ ("core" | "app-extension") => {
                                let message =
                                    parsed.unwrap_or_else(|error| panic!("{name}: {error}"));
                                assert!(
                                    matches!(
                                        (&message, kind),
                                        (FriendzMessage::Core(_), "core")
                                            | (
                                                FriendzMessage::AppExtension { .. },
                                                "app-extension"
                                            )
                                    ),
                                    "{name}: unexpected message kind"
                                );
                                let encoded = serde_json::to_value(message).unwrap();
                                assert_eq!(encoded, expected["rust"], "{name}: rewrite");
                                let replay: FriendzMessage =
                                    serde_json::from_value(encoded.clone()).unwrap();
                                assert_eq!(
                                    serde_json::to_value(replay).unwrap(),
                                    encoded,
                                    "{name}: second rewrite"
                                );
                            }
                            other => panic!("{name}: unknown kind {other}"),
                        }
                    }
                    "friend-edge" => {
                        let mut edge: FriendEdge = serde_json::from_value(input.clone())
                            .unwrap_or_else(|error| panic!("{name}: {error}"));
                        assert_eq!(
                            serde_json::to_value(&edge).unwrap(),
                            input,
                            "{name}: initial rewrite"
                        );
                        if let Some(alias) = case["edit"].get("alias") {
                            edge.alias = Some(alias.as_str().unwrap().to_string());
                        } else {
                            edge.tombstone(case["edit"]["tombstoneAt"].as_i64().unwrap());
                        }
                        let encoded = serde_json::to_value(edge).unwrap();
                        assert_eq!(encoded, case["expected"], "{name}: edited rewrite");
                        let replay: FriendEdge = serde_json::from_value(encoded.clone()).unwrap();
                        assert_eq!(
                            serde_json::to_value(replay).unwrap(),
                            encoded,
                            "{name}: second rewrite"
                        );
                    }
                    "friend-edge-invalid" => assert!(
                        serde_json::from_value::<FriendEdge>(input).is_err(),
                        "{name}: accepted malformed friend edge"
                    ),
                    other => panic!("{name}: unknown category {other}"),
                }
            }
        }
    }
}
